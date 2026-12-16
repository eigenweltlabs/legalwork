import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { RecorderService } from "./audio/recorder-service.mjs";

/** A finished recording of this computer's, linked to a project. */
async function recorded(service, projectId) {
  const id = "rec_kickoff";
  const folderPath = path.join(service.recordingsDir, id);
  await fsp.mkdir(folderPath, { recursive: true });
  await fsp.writeFile(path.join(folderPath, "audio.webm"), "audio");
  await fsp.writeFile(path.join(folderPath, "transcript.json"), JSON.stringify({ segments: [{ id: "s1", startMs: 0, endMs: 1000, text: "Hallo", final: true, speaker: 0 }] }));
  await fsp.writeFile(path.join(folderPath, "transcript.jsonl"), "{}\n");
  await fsp.writeFile(path.join(folderPath, "meta.json"), JSON.stringify({
    id, title: "Kickoff", createdAt: Date.now() - 60_000, durationMs: 1000, language: "de", modelId: null, sources: ["microphone"],
    folderPath, audioPath: path.join(folderPath, "audio.webm"), transcriptPath: path.join(folderPath, "transcript.json"),
    sizeBytes: 5, segmentCount: 1, status: "complete", error: null, projectIds: [projectId],
  }));
  return id;
}

/** What project sync does between the two computers: the shared copy arrives as the firm has it. */
async function synced(from, to) {
  await fsp.rm(to, { recursive: true, force: true });
  await fsp.cp(from, to, { recursive: true });
}

test("a project's recordings reach a colleague as the project's, changes go both ways, and one deleted leaves the project for everyone", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "legalwork-shared-recordings-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const anna = new RecorderService({ userDataDir: path.join(root, "anna") });
  const ben = new RecorderService({ userDataDir: path.join(root, "ben") });
  const annas = path.join(root, "anna-project", "recordings");
  const bens = path.join(root, "ben-project", "recordings");
  const id = await recorded(anna, "anna-project");

  // Anna's finished recording goes into the project's copy: its files and details, never her paths or the journal.
  assert.deepEqual(await anna.shareProjectRecordings("anna-project", annas, [], "Anna"), [id]);
  assert.deepEqual((await fsp.readdir(path.join(annas, id))).sort(), ["audio.webm", "recording.json", "transcript.json"]);
  const details = JSON.parse(await fsp.readFile(path.join(annas, id, "recording.json"), "utf8"));
  assert.equal(details.title, "Kickoff");
  assert.equal(details.sharedBy, "Anna");
  assert.ok(!JSON.stringify(details).includes(root), "no path of Anna's computer");

  // On Ben's computer it is one of his project's recordings, from Anna.
  await synced(annas, bens);
  assert.deepEqual(await ben.shareProjectRecordings("ben-project", bens, [], "Ben"), [id]);
  const [arrived] = await ben.listRecordings();
  assert.equal(arrived.title, "Kickoff");
  assert.equal(arrived.sharedBy, "Anna");
  assert.deepEqual(arrived.projectIds, ["ben-project"]);
  assert.equal(arrived.audioPath, path.join(ben.recordingsDir, id, "audio.webm"));
  assert.equal((await ben.getRecording(id)).segments[0].text, "Hallo");

  // Ben renames it: the new title reaches Anna.
  await new Promise((resolve) => setTimeout(resolve, 20));
  await ben.renameRecording(id, "Kickoff Acme");
  assert.deepEqual(await ben.shareProjectRecordings("ben-project", bens, [id], "Ben"), [id]);
  await synced(bens, annas);
  assert.deepEqual(await anna.shareProjectRecordings("anna-project", annas, [id], "Anna"), [id]);
  assert.equal((await anna.getRecording(id)).meta.title, "Kickoff Acme");

  // Ben deletes it: it leaves the project; Anna keeps her own recording, outside the project.
  await ben.deleteRecording(id);
  assert.deepEqual(await ben.shareProjectRecordings("ben-project", bens, [id], "Ben"), []);
  await synced(bens, annas);
  assert.deepEqual(await anna.shareProjectRecordings("anna-project", annas, [id], "Anna"), []);
  const [kept] = await anna.listRecordings();
  assert.equal(kept.id, id);
  assert.deepEqual(kept.projectIds, []);
});

test("a recording still being worked on waits, and one of a colleague's taken off the project here is deleted here", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "legalwork-shared-recordings-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const anna = new RecorderService({ userDataDir: path.join(root, "anna") });
  const ben = new RecorderService({ userDataDir: path.join(root, "ben") });
  const annas = path.join(root, "anna-project", "recordings");
  const bens = path.join(root, "ben-project", "recordings");
  const id = await recorded(anna, "anna-project");
  const metaPath = path.join(anna.recordingsDir, id, "meta.json");
  const meta = JSON.parse(await fsp.readFile(metaPath, "utf8"));
  await fsp.writeFile(metaPath, JSON.stringify({ ...meta, summaryProcessing: true }));
  anna.summaryJobs.set(id, { controller: new AbortController(), promise: Promise.resolve() });
  assert.deepEqual(await anna.shareProjectRecordings("anna-project", annas, [], "Anna"), []);
  anna.summaryJobs.delete(id);
  await fsp.writeFile(metaPath, JSON.stringify(meta));
  assert.deepEqual(await anna.shareProjectRecordings("anna-project", annas, [], "Anna"), [id]);

  // Anna's copy, gone from the project on Ben's side: Ben's copy goes entirely.
  await synced(annas, bens);
  await ben.shareProjectRecordings("ben-project", bens, [], "Ben");
  await fsp.rm(path.join(bens, id), { recursive: true });
  assert.deepEqual(await ben.shareProjectRecordings("ben-project", bens, [id], "Ben"), []);
  assert.deepEqual(await ben.listRecordings(), []);
});
