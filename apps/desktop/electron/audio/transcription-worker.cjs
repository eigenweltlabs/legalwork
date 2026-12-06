/**
 * Local transcription worker — runs inside an Electron utilityProcess.
 *
 * Loads sherpa-onnx (native N-API addon, prebuilt per platform) and turns a
 * 16 kHz mono Float32 PCM stream into transcript segments using the same
 * recipe as MacWhisper's live captions:
 *
 *   PCM → Silero VAD (speech segmentation) → offline recognizer
 *   (Whisper or NVIDIA Parakeet) → final segments with timestamps.
 *
 * While speech is still in progress the current speech buffer is re-decoded
 * every ~1.5 s of audio to produce partial captions, which the final VAD
 * segment then replaces. Runs out-of-process so a native crash or a slow
 * decode can never wedge the Electron main process.
 *
 * Protocol (postMessage both ways):
 *   in : { type: "load", model, vadPath, language, numThreads }
 *   in : { type: "pcm", streamId, buffer: ArrayBuffer }   // Float32 samples
 *   in : { type: "finalize", streamId }                   // flush + close stream
 *   in : { type: "drop", streamId }                       // discard stream state and its queued decodes
 *   in : { type: "pace", paused }                          // hold queued decodes (an import yields to the user)
 *   out: { type: "ready" } | { type: "load-error", error }
 *   out: { type: "partial" | "segment", streamId, text, startMs, endMs }
 *        (segment also: decodeMs, audioMs — decode wall time and decoded audio, for speed measurement)
 *   out: { type: "finalized", streamId }
 *   out: { type: "decode-error", streamId, startMs, endMs, error } // a speech segment could not be decoded
 *   out: { type: "busy" }                                 // heartbeat while decodes are queued
 */

"use strict";

const { LiveSpeakers } = require("./live-speakers.cjs");
const SAMPLE_RATE = 16000;
const VAD_WINDOW = 512; // Silero v4/v5 window at 16 kHz
const MAX_SPEECH_SECONDS = 18; // force-split long monologues (Parakeet caps ~20 s)
const PARTIAL_INTERVAL_SAMPLES = SAMPLE_RATE * 1.5;
const PARTIAL_MAX_SAMPLES = SAMPLE_RATE * 15;
// Silero cuts speech at the exact on/offset, so a transducer loses the first
// ~100-300 ms of a word and drops or garbles it. Decode a little raw audio
// from before/after each VAD segment (kept in a rolling ring) so onsets and
// tails survive; the reported timestamps still cover only the speech itself.
const PREROLL_SAMPLES = Math.round(SAMPLE_RATE * 0.3);
const HANGOVER_SAMPLES = Math.round(SAMPLE_RATE * 0.3);
const RING_SAMPLES = SAMPLE_RATE * 30; // covers maxSpeech (18 s) + padding

// Electron utilityProcess exposes process.parentPort; plain-node forks (unit
// tests) fall back to the classic child-process channel with the same shape.
const port = process.parentPort ?? {
  postMessage: (message) => process.send?.(message),
  on: (eventName, callback) => {
    if (eventName === "message") process.on("message", (data) => callback({ data }));
  },
};

let sherpa = null;
let recognizer = null;
// Multilingual Whisper names a language in every result it decodes. sherpa-onnx
// catches a failed decode (e.g. "bad allocation" when the model does not fit in
// memory), logs "Return an empty result" and returns a result with neither text
// nor language, which is how a failure is told apart from silence. Turned off
// for a model that decodes text without naming a language (English-only).
let resultNamesLanguage = false;
let vadConfig = null;
let decodeQueue = Promise.resolve();
/** @type {Map<string, StreamState>} */
const streams = new Map();
let segmentCounter = 0;
// Each retained capture gets its own stable voice clusters. Models are loaded
// lazily, after sherpa has initialized, and audio is limited to VAD segments.
const liveSpeakers = new Map();

function identifySpeaker(streamId, samples) {
  const entry = liveSpeakers.get(streamId);
  if (!entry || entry.failed) return null;
  try {
    entry.detector ??= new LiveSpeakers(sherpa, entry.config);
    return entry.detector.identify(samples);
  } catch (error) {
    entry.failed = true;
    send({ type: "diarize-error", streamId, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

function send(message) {
  try {
    port.postMessage(message);
  } catch {
    // parent gone — nothing sensible to do
  }
}

// A native-addon throw (e.g. Electron's "External buffers are not allowed")
// must reach the UI as a readable error, not a silent exit-code-1. Report,
// then die so the service can respawn a clean process.
process.on("uncaughtException", (error) => {
  send({ type: "load-error", error: `Transcriber crashed: ${error?.message ?? String(error)}` });
  setTimeout(() => process.exit(1), 50);
});

class StreamState {
  constructor(streamId) {
    this.streamId = streamId;
    this.vad = new sherpa.Vad(vadConfig, 120);
    this.pending = new Float32Array(0); // < VAD_WINDOW leftover
    this.totalSamples = 0;
    this.speechChunks = [];
    this.speechChunkSamples = 0;
    this.speechStartSample = 0;
    this.inSpeech = false;
    this.samplesSincePartial = 0;
    this.partialGeneration = 0;
    this.partialPending = false;
    this.dropped = false; // set by "drop": its queued decodes are skipped
    // Rolling raw-audio ring for onset/tail padding (see PREROLL_SAMPLES).
    this.ring = new Float32Array(RING_SAMPLES);
    this.ringHead = 0;
    this.ringCount = 0;
  }
}

/** Append a window of raw samples to the stream's rolling ring buffer. */
function pushRing(state, window) {
  const ring = state.ring;
  const size = ring.length;
  let head = state.ringHead;
  for (let i = 0; i < window.length; i++) {
    ring[head] = window[i];
    head = head + 1 === size ? 0 : head + 1;
  }
  state.ringHead = head;
  state.ringCount = Math.min(state.ringCount + window.length, size);
}

/**
 * Read absolute sample range [startAbs, endAbs) from the ring, clamped to
 * what it still holds (the newest RING_SAMPLES ending at state.totalSamples).
 */
function ringSlice(state, startAbs, endAbs) {
  const ring = state.ring;
  const size = ring.length;
  const ringEndAbs = state.totalSamples;
  const ringStartAbs = ringEndAbs - state.ringCount;
  const a = Math.max(startAbs, ringStartAbs, 0);
  const b = Math.min(endAbs, ringEndAbs);
  if (b <= a) return new Float32Array(0);
  const out = new Float32Array(b - a);
  for (let i = 0; i < out.length; i++) {
    let pos = (state.ringHead - (ringEndAbs - (a + i))) % size;
    if (pos < 0) pos += size;
    out[i] = ring[pos];
  }
  return out;
}

function configureRecognizer(model, language, numThreads) {
  const common = {
    tokens: model.files["tokens.txt"],
    numThreads: Math.max(1, numThreads | 0),
    provider: "cpu",
    debug: 0,
  };
  if (model.kind === "whisper") {
    return {
      featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
      modelConfig: {
        ...common,
        whisper: {
          encoder: model.files["encoder.int8.onnx"],
          decoder: model.files["decoder.int8.onnx"],
          language: language === "auto" ? "" : language,
          task: "transcribe",
          tailPaddings: -1,
        },
      },
    };
  }
  return {
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      ...common,
      modelType: "nemo_transducer",
      transducer: {
        encoder: model.files["encoder.int8.onnx"],
        decoder: model.files["decoder.int8.onnx"],
        joiner: model.files["joiner.int8.onnx"],
      },
    },
  };
}

// Test hook: real VAD, canned recognizer — lets CI exercise the whole
// worker pipeline without gigabyte ASR models (see audio-recorder.test.mjs).
const FAKE_ASR = process.env.LEGALWORK_TRANSCRIBER_FAKE_ASR === "1";

async function handleLoad(message) {
  try {
    if (!sherpa) {
      // Lazy require so a missing platform package reports through
      // load-error instead of crashing the process at startup.
      sherpa = require("sherpa-onnx-node");
    }
    vadConfig = {
      sileroVad: {
        model: message.vadPath,
        threshold: 0.5,
        minSpeechDuration: 0.25,
        minSilenceDuration: 0.5,
        maxSpeechDuration: MAX_SPEECH_SECONDS,
        windowSize: VAD_WINDOW,
      },
      sampleRate: SAMPLE_RATE,
      numThreads: 1,
      provider: "cpu",
      debug: 0,
    };
    if (FAKE_ASR) {
      recognizer = { fake: true };
    } else {
      const config = configureRecognizer(message.model, message.language, message.numThreads ?? 2);
      recognizer = await sherpa.OfflineRecognizer.createAsync(config);
      resultNamesLanguage = message.model.kind === "whisper";
    }
    streams.clear();
    send({ type: "ready" });
  } catch (error) {
    recognizer = null;
    send({ type: "load-error", error: error instanceof Error ? error.message : String(error) });
  }
}

let pendingDecodes = 0;
let heartbeat = null;
// While paused (the app's background-work scheduler holds an import back), queued decodes wait (the one running
// finishes) and incoming audio and finalize requests are held in order, so not even voice detection runs.
// Heartbeats continue, so the service knows the worker is alive.
let paceGate = null;
let releasePace = null;
/** @type {object[]} */
let held = [];
let heldHeartbeat = null;

function setPaused(paused) {
  if (paused && !paceGate) {
    paceGate = new Promise((resolve) => { releasePace = resolve; });
    heldHeartbeat = setInterval(() => { if (held.length) send({ type: "busy" }); }, 10_000);
    heldHeartbeat.unref?.();
  } else if (!paused && paceGate) {
    releasePace();
    paceGate = null;
    releasePace = null;
    clearInterval(heldHeartbeat);
    heldHeartbeat = null;
    const replay = held;
    held = [];
    for (const message of replay) handleMessage(message);
  }
}

// Streams whose finalize is queued; a drop must still reach their queued decodes.
const finalizing = new Map();

/**
 * Serialize decodes — one at a time keeps CPU predictable during calls. While
 * work is queued, a heartbeat tells the service the worker is alive even when
 * one slow decode takes minutes, so it can wait without a fixed deadline.
 */
function enqueueDecode(task) {
  pendingDecodes += 1;
  if (!heartbeat) {
    heartbeat = setInterval(() => send({ type: "busy" }), 10_000);
    heartbeat.unref?.();
  }
  const gated = async () => {
    while (paceGate) await paceGate;
    return task();
  };
  decodeQueue = decodeQueue.then(gated, gated).finally(() => {
    pendingDecodes -= 1;
    if (pendingDecodes === 0) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  });
  return decodeQueue;
}

async function decodeSamples(samples) {
  if (FAKE_ASR) {
    return `[decoded ${samples.length} samples]`;
  }
  const stream = recognizer.createStream();
  stream.acceptWaveform({ samples, sampleRate: SAMPLE_RATE });
  const result = await recognizer.decodeAsync(stream);
  const text = typeof result?.text === "string" ? result.text.trim() : "";
  if (resultNamesLanguage && !result?.lang) {
    if (text) resultNamesLanguage = false;
    else throw new Error("The speech model returned no result for this audio (decode failed).");
  }
  return text;
}

function concatChunks(chunks, totalLength) {
  const merged = new Float32Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

function msFromSamples(sampleIndex) {
  return Math.round((sampleIndex / SAMPLE_RATE) * 1000);
}

function drainVadSegments(state) {
  while (!state.vad.isEmpty()) {
    // enableExternalBuffer=false: Electron forbids N-API external buffers
    // ("External buffers are not allowed"), and the default (true) made this
    // call throw — killing the worker on the first speech frame. The copy
    // into a V8-owned buffer is trivial next to the decode that follows.
    const segment = state.vad.front(false);
    state.vad.pop();
    const startMs = msFromSamples(segment.start);
    const endMs = msFromSamples(segment.start + segment.samples.length);
    const generation = ++state.partialGeneration;
    // The finalized VAD segment supersedes any partial for this speech run.
    state.speechChunks = [];
    state.speechChunkSamples = 0;
    state.samplesSincePartial = 0;
    // Decode the segment plus a little raw pre-roll/hangover so the first and
    // last words aren't clipped; fall back to the bare VAD samples if the ring
    // no longer holds the padded range.
    const speech = segment.samples;
    const padded = ringSlice(
      state,
      segment.start - PREROLL_SAMPLES,
      segment.start + speech.length + HANGOVER_SAMPLES,
    );
    const samples = padded.length >= speech.length ? padded : speech;
    void enqueueDecode(async () => {
      if (!recognizer || state.dropped) return;
      try {
        const decodeStarted = performance.now();
        const text = await decodeSamples(samples);
        const decodeMs = Math.round(performance.now() - decodeStarted);
        if (text) {
          send({
            type: "segment",
            streamId: state.streamId,
            id: `seg-${++segmentCounter}`,
            decodeMs,
            audioMs: msFromSamples(samples.length),
            generation,
            speaker: identifySpeaker(state.streamId, speech),
            text,
            startMs,
            endMs,
          });
        } else {
          // Nothing decodable (noise/music) — tell consumers so a partial
          // emitted for this speech run doesn't stay on screen forever.
          send({ type: "partial-clear", streamId: state.streamId, endMs });
        }
      } catch (error) {
        // This audio is not in the transcript: the service counts it as lost.
        send({ type: "decode-error", streamId: state.streamId, startMs, endMs, error: error instanceof Error ? error.message : String(error) });
        send({ type: "partial-clear", streamId: state.streamId, endMs });
      }
    });
  }
}

function maybeEmitPartial(state) {
  if (!state.inSpeech || state.partialPending || state.samplesSincePartial < PARTIAL_INTERVAL_SAMPLES) return;
  if (state.speechChunkSamples < SAMPLE_RATE * 0.8) return;
  state.samplesSincePartial = 0;
  const generation = state.partialGeneration;
  let samples = concatChunks(state.speechChunks, state.speechChunkSamples);
  let startSample = state.speechStartSample;
  if (samples.length > PARTIAL_MAX_SAMPLES) {
    startSample += samples.length - PARTIAL_MAX_SAMPLES;
    samples = samples.subarray(samples.length - PARTIAL_MAX_SAMPLES);
  }
  const startMs = msFromSamples(startSample);
  const endMs = msFromSamples(state.speechStartSample + state.speechChunkSamples);
  state.partialPending = true;
  void enqueueDecode(async () => {
    try {
      if (!recognizer || state.dropped || generation !== state.partialGeneration) return;
      const text = await decodeSamples(samples);
      if (text && generation === state.partialGeneration) {
        send({ type: "partial", streamId: state.streamId, text, startMs, endMs });
      }
    } catch {
      // partials are best-effort
    } finally { state.partialPending = false; }
  });
}

function feedPcm(state, samples) {
  // Stitch leftovers so the VAD always sees exact windows.
  let merged = samples;
  if (state.pending.length > 0) {
    merged = new Float32Array(state.pending.length + samples.length);
    merged.set(state.pending, 0);
    merged.set(samples, state.pending.length);
  }
  let offset = 0;
  while (offset + VAD_WINDOW <= merged.length) {
    const window = merged.subarray(offset, offset + VAD_WINDOW);
    state.vad.acceptWaveform(window);
    pushRing(state, window);
    const wasInSpeech = state.inSpeech;
    state.inSpeech = state.vad.isDetected();
    if (state.inSpeech) {
      if (!wasInSpeech) {
        state.speechChunks = [];
        state.speechChunkSamples = 0;
        state.speechStartSample = state.totalSamples;
        state.samplesSincePartial = 0;
        state.partialGeneration += 1;
      }
      state.speechChunks.push(Float32Array.from(window));
      state.speechChunkSamples += window.length;
      state.samplesSincePartial += window.length;
    }
    state.totalSamples += VAD_WINDOW;
    offset += VAD_WINDOW;
    drainVadSegments(state);
  }
  state.pending = merged.length > offset ? Float32Array.from(merged.subarray(offset)) : new Float32Array(0);
  maybeEmitPartial(state);
}

function handlePcm(message) {
  if (!recognizer) return;
  let state = streams.get(message.streamId);
  if (!state) {
    state = new StreamState(message.streamId);
    streams.set(message.streamId, state);
  }
  feedPcm(state, new Float32Array(message.buffer));
}

function handleFinalize(message) {
  const state = streams.get(message.streamId);
  if (state) {
    streams.delete(message.streamId);
    finalizing.set(message.streamId, state);
    try {
      // The capture flush may end between VAD windows. Preserve every real
      // sample, padding only the last window with silence before VAD flush.
      if (state.pending.length > 0) {
        feedPcm(state, new Float32Array(VAD_WINDOW - state.pending.length));
      }
      state.vad.flush();
      drainVadSegments(state);
    } catch {
      // flush is best-effort; segments so far are already out
    }
  }
  // Keep speaker state alive until all queued speech segments have finished.
  void enqueueDecode(async () => {
    if (finalizing.get(message.streamId) === state) finalizing.delete(message.streamId);
    liveSpeakers.delete(message.streamId);
    send({ type: "finalized", streamId: message.streamId });
  });
}

port.on("message", (event) => {
  const message = event.data;
  if (!message || typeof message !== "object") return;
  if (paceGate && (message.type === "pcm" || message.type === "finalize")) {
    held.push(message);
    return;
  }
  handleMessage(message);
});

function handleMessage(message) {
  switch (message.type) {
    case "load":
      void handleLoad(message);
      break;
    case "pcm":
      handlePcm(message);
      break;
    case "diarize-begin":
      liveSpeakers.set(message.streamId, { config: message, detector: null, failed: false });
      break;
    case "finalize":
      handleFinalize(message);
      break;
    case "drop": {
      for (const dropped of [streams.get(message.streamId), finalizing.get(message.streamId)]) if (dropped) dropped.dropped = true;
      finalizing.delete(message.streamId);
      held = held.filter((item) => item.streamId !== message.streamId);
      streams.delete(message.streamId);
      liveSpeakers.delete(message.streamId);
      break;
    }
    case "pace":
      setPaused(message.paused === true);
      break;
    case "stop":
      process.exit(0);
      break;
    default:
      break;
  }
}

send({ type: "booted" });
