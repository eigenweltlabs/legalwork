import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { constants, setPriority } from "node:os";
import { backgroundBudgets, type BackgroundBudgets } from "./budgets.js";

/**
 * One scheduler for the app's heavy local work: OCR and document preparation, local transcription of imported
 * audio, sandbox boot. It lives in the server because OCR, preparation and the sandbox start there and the server
 * sees every chat turn's engine events; the desktop app runs this server in its own main process, so the recorder
 * and the window's input events reach the same instance through `backgroundWork()` without a request.
 *
 * - One lane: at most one job of origin "user" or "background" runs at a time; the rest wait in order ("user"
 *   before "background", first come first served within each). Work for the running chat turn ("interactive":
 *   an agent's OCR read, the sandbox boot) starts at once; the job in the lane pauses at its next checkpoint.
 *   A unit already in progress (one page, one speech segment) always finishes.
 * - Yield to the user: while a key, click or scroll arrived in the last `quietMs`, or a chat turn runs, the lane's
 *   job is paused at its checkpoints (or, for a job the user waits for and that is only competing with typing,
 *   throttled to the lowest process priority). No pause lasts longer than `maxPauseMs` in one piece; then the job
 *   runs throttled for `sliceMs`.
 * - Processes bound to a job run below normal priority, and at idle priority while their job is paused,
 *   throttled or waiting.
 */
export type JobOrigin = "interactive" | "user" | "background";
export type JobKind = "ocr" | "document-preparation" | "transcription" | "sandbox-boot";
/** run: full speed (below-normal priority) · throttle: keep going at idle priority · pause: stop at the next checkpoint. */
export type JobPace = "run" | "throttle" | "pause";

export type JobInput = {
  kind: JobKind;
  origin: JobOrigin;
  /** Shown to the user, e.g. the file name. */
  label: string;
  /** Cancels the job's own work; the job then finishes itself. Jobs without it cannot be cancelled from a list. */
  cancel?: () => void;
  /** Called on every pace change, for work that is paused by other means than checkpoints (a transcription worker). */
  onPace?: (pace: JobPace, job: BackgroundJob) => void;
  signal?: AbortSignal;
};

export type JobSnapshot = {
  id: string;
  kind: JobKind;
  origin: JobOrigin;
  label: string;
  state: "queued" | "running" | "paused" | "throttled";
  /** 1 = next to start. */
  position?: number;
  /** Label of the job this one waits for. */
  waitingFor?: string;
  done?: number;
  total?: number;
  cancellable: boolean;
  queuedAt: number;
  startedAt?: number;
};

type Options = {
  budgets?: Pick<BackgroundBudgets, "quietMs" | "turnStaleMs" | "maxPauseMs" | "sliceMs">;
  now?: () => number;
  setProcessPriority?: (pid: number, priority: number) => void;
  log?: (line: string) => void;
};

export class BackgroundJob {
  readonly id = randomUUID();
  readonly queuedAt: number;
  state: "queued" | "running" | "finished" = "queued";
  pace: JobPace = "pause";
  startedAt?: number;
  done?: number;
  total?: number;
  /** Time this job spent paused or waiting for the lane after it first started. */
  heldMs = 0;
  /** Resolves when the job may start; never rejects. */
  readonly started: Promise<void>;
  private grant!: () => void;
  private granted = false;
  private readonly waiters = new Set<() => void>();
  private readonly processes = new Map<number, { applied?: number; restore: number }>();
  /** Start of the current pause, for the starvation bound. */
  pausedAt?: number;
  sliceUntil?: number;
  timer?: ReturnType<typeof setTimeout>;
  heldSince?: number;

  constructor(private readonly owner: BackgroundWork, readonly input: JobInput, now: number) {
    this.queuedAt = now;
    this.started = new Promise(resolve => { this.grant = resolve; });
  }

  get kind() { return this.input.kind; }
  get origin() { return this.input.origin; }

  /** Waits while the scheduler holds this job back (paused or waiting for the lane). Call between units of work. */
  async checkpoint(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    while (this.state === "queued" || (this.state === "running" && this.pace === "pause")) {
      await new Promise<void>((resolve, reject) => {
        const wake = () => { this.waiters.delete(wake); signal?.removeEventListener("abort", abort); resolve(); };
        const abort = () => { this.waiters.delete(wake); reject(signal?.reason); };
        this.waiters.add(wake);
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
  }

  progress(done: number, total?: number) {
    this.done = done;
    if (total !== undefined) this.total = total;
  }

  /** Runs this process at the job's priority until the returned function is called, which sets `restore`. */
  bindProcess(pid: number | undefined, restore: number = constants.priority.PRIORITY_BELOW_NORMAL): () => void {
    if (pid === undefined || this.state === "finished") return () => {};
    this.processes.set(pid, { restore });
    this.owner.applyPriority(this);
    return () => {
      if (!this.processes.has(pid)) return;
      this.processes.delete(pid);
      // Back to the process's own default; the next job binds it again.
      this.owner.setPriority(pid, restore);
    };
  }

  finish() { this.owner.finish(this); }

  /** @internal */
  start(now: number) {
    this.state = "running";
    this.startedAt ??= now;
    if (!this.granted) { this.granted = true; this.grant(); }
  }
  /** @internal */
  wake() { for (const wake of [...this.waiters]) wake(); }
  /** @internal */
  boundProcesses() { return this.processes; }
}

const PRIORITY_RUN = constants.priority.PRIORITY_BELOW_NORMAL;
const PRIORITY_HELD = constants.priority.PRIORITY_LOW;
const TURN_START = new Set(["session.execution.started"]);
const TURN_END = new Set(["session.idle", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.deleted"]);

export class BackgroundWork {
  private readonly jobs: BackgroundJob[] = [];
  private holder?: BackgroundJob;
  private readonly storage = new AsyncLocalStorage<BackgroundJob>();
  private readonly listeners = new Set<() => void>();
  private readonly budgets: NonNullable<Options["budgets"]>;
  /** The budgets of every kind of heavy work, for workers in other parts of the app (the desktop recorder). */
  readonly limits: BackgroundBudgets = backgroundBudgets;
  private readonly now: () => number;
  private lastInput = Number.NEGATIVE_INFINITY;
  private inputActive = false;
  private quietTimer?: ReturnType<typeof setTimeout>;
  private readonly turns = new Map<string, number>();
  private turnTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: Options = {}) {
    this.budgets = options.budgets ?? backgroundBudgets;
    this.now = options.now ?? Date.now;
  }

  /** Queues a job. Interactive jobs start at once. Call `finish()` when it ends, however it ends. */
  start(input: JobInput): BackgroundJob {
    const job = new BackgroundJob(this, input, this.now());
    this.jobs.push(job);
    this.log(`queued ${job.kind} ${job.origin} ${job.id.slice(0, 8)}`);
    this.update();
    return job;
  }

  /** Runs `task` as one job: waits for the lane, makes the job current for checkpoints in the work it starts, and
   * finishes it afterwards. */
  async run<T>(input: JobInput, task: (job: BackgroundJob) => Promise<T>): Promise<T> {
    const job = this.start(input);
    try {
      await job.checkpoint(input.signal);
      return await this.storage.run(job, () => task(job));
    } finally { job.finish(); }
  }

  /** Runs `task` with `job` as the current job, so checkpoints and process bindings deeper down reach it. */
  within<T>(job: BackgroundJob, task: () => T): T { return this.storage.run(job, task); }

  /** The job whose work is running in this async context, if any. */
  current(): BackgroundJob | undefined { return this.storage.getStore(); }

  /** A key, click, scroll or touch in one of the app's windows. Cheap: changes state only on transitions. */
  noteInput() {
    this.lastInput = this.now();
    if (!this.inputActive) {
      this.inputActive = true;
      this.update();
    }
    this.armQuiet();
  }

  /** Engine events of every chat (as streamed to the window): a turn runs from its first busy status or
   * execution start until it is idle, failed, interrupted or deleted. */
  noteEngineEvent(event: { type: string; sessionID?: string; status?: string }) {
    const id = event.sessionID;
    if (!id) return;
    const starts = TURN_START.has(event.type) || (event.type === "session.status" && (event.status === "busy" || event.status === "retry"));
    const ends = TURN_END.has(event.type) || (event.type === "session.status" && event.status === "idle");
    if (ends) {
      if (!this.turns.delete(id)) return;
      this.log(`turn ended ${event.type}${event.status ? `:${event.status}` : ""} ${id.slice(-8)}; ${this.turns.size} running`);
      // The answer has just arrived; the user reads it. Resume like after typing.
      this.noteInput();
      if (!this.turns.size) this.update();
      return;
    }
    if (!starts && !this.turns.has(id)) return;
    const first = !this.turns.size;
    if (!this.turns.has(id)) this.log(`turn started ${event.type}${event.status ? `:${event.status}` : ""} ${id.slice(-8)}`);
    this.turns.set(id, this.now());
    this.armTurnTimer();
    if (first) this.update();
  }

  /** Why background work is held back right now, if it is. */
  activity(): { input: boolean; turn: boolean; interactive: boolean } {
    return { input: this.inputActive, turn: this.turns.size > 0, interactive: this.jobs.some(job => job.origin === "interactive") };
  }

  snapshot(): JobSnapshot[] {
    const queued = this.jobs.filter(job => job.state === "queued");
    return this.jobs.map(job => ({
      id: job.id, kind: job.kind, origin: job.origin, label: job.input.label,
      state: job.state === "queued" ? "queued" : job.pace === "pause" ? "paused" : job.pace === "throttle" ? "throttled" : "running",
      ...job.state === "queued" ? { position: queued.indexOf(job) + 1, ...this.holder ? { waitingFor: this.holder.input.label } : {} } : {},
      ...job.done !== undefined ? { done: job.done } : {}, ...job.total !== undefined ? { total: job.total } : {},
      cancellable: Boolean(job.input.cancel), queuedAt: job.queuedAt, ...job.startedAt !== undefined ? { startedAt: job.startedAt } : {},
    }));
  }

  job(id: string) { return this.jobs.find(job => job.id === id); }

  cancel(id: string): boolean {
    const job = this.job(id);
    if (!job?.input.cancel) return false;
    job.input.cancel();
    return true;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** @internal */
  finish(job: BackgroundJob) {
    if (job.state === "finished") return;
    const index = this.jobs.indexOf(job);
    if (index >= 0) this.jobs.splice(index, 1);
    if (this.holder === job) this.holder = undefined;
    if (job.heldSince !== undefined) job.heldMs += this.now() - job.heldSince;
    clearTimeout(job.timer);
    job.state = "finished";
    job.wake();
    for (const [pid, bound] of job.boundProcesses()) this.setPriority(pid, bound.restore);
    job.boundProcesses().clear();
    const ran = job.startedAt === undefined ? 0 : this.now() - job.startedAt;
    this.log(`finished ${job.kind} ${job.origin} ${job.id.slice(0, 8)} waited=${(job.startedAt ?? this.now()) - job.queuedAt}ms ran=${ran}ms held=${job.heldMs}ms`);
    this.update();
  }

  /** @internal */
  applyPriority(job: BackgroundJob) {
    const priority = job.origin === "interactive" || (job.state === "running" && job.pace === "run") ? PRIORITY_RUN : PRIORITY_HELD;
    for (const [pid, bound] of job.boundProcesses()) {
      if (bound.applied === priority) continue;
      bound.applied = priority;
      this.setPriority(pid, priority);
    }
  }

  /** @internal */
  setPriority(pid: number, priority: number) {
    try { (this.options.setProcessPriority ?? setPriority)(pid, priority); } catch { /* The process already exited. */ }
  }

  private update() {
    const now = this.now();
    // The lane: a job the user waits for takes it from background work at that job's next checkpoint.
    const next = this.jobs.find(job => job.state === "queued" && job.origin === "user")
      ?? this.jobs.find(job => job.state === "queued" && job.origin === "background");
    if (this.holder && next && this.holder.origin === "background" && next.origin === "user") {
      this.holder.state = "queued";
      this.log(`yielded ${this.holder.kind} ${this.holder.id.slice(0, 8)} to ${next.kind} ${next.id.slice(0, 8)}`);
      this.holder = undefined;
    }
    if (!this.holder && next) {
      this.holder = next;
      next.start(now);
      this.log(`started ${next.kind} ${next.origin} ${next.id.slice(0, 8)} after ${now - next.queuedAt}ms`);
    }
    for (const job of this.jobs) {
      if (job.origin === "interactive") job.start(now);
      const pace = this.paceOf(job, now);
      const held = job.state === "queued" || pace === "pause";
      if (held && job.startedAt !== undefined) job.heldSince ??= now;
      else if (!held && job.heldSince !== undefined) { job.heldMs += now - job.heldSince; job.heldSince = undefined; }
      const changed = pace !== job.pace;
      job.pace = pace;
      this.applyPriority(job);
      if (changed || job.state === "running") job.wake();
      if (changed) job.input.onPace?.(pace, job);
    }
    for (const listener of this.listeners) listener();
  }

  private paceOf(job: BackgroundJob, now: number): JobPace {
    if (job.origin === "interactive") return "run";
    if (job.state !== "running") { this.clearPause(job); return "pause"; }
    const interactive = this.jobs.some(other => other.origin === "interactive");
    const turn = this.turns.size > 0;
    if (!interactive && !turn && !this.inputActive) { this.clearPause(job); return "run"; }
    // Typing alone only throttles a job the user started and waits for; everything else pauses.
    if (job.origin === "user" && !interactive && !turn) { this.clearPause(job); return "throttle"; }
    if (job.sliceUntil !== undefined && now < job.sliceUntil) return "throttle";
    if (job.sliceUntil !== undefined || job.pausedAt === undefined) {
      job.sliceUntil = undefined;
      job.pausedAt = now;
    }
    const limit = this.budgets.maxPauseMs[job.origin];
    if (now - job.pausedAt >= limit) {
      // Paused long enough in one piece: run one slice so the job keeps moving.
      job.pausedAt = undefined;
      job.sliceUntil = now + this.budgets.sliceMs;
      this.arm(job, this.budgets.sliceMs);
      return "throttle";
    }
    this.arm(job, job.pausedAt + limit - now);
    return "pause";
  }

  private clearPause(job: BackgroundJob) {
    job.pausedAt = undefined;
    job.sliceUntil = undefined;
    clearTimeout(job.timer);
    job.timer = undefined;
  }

  private arm(job: BackgroundJob, delay: number) {
    clearTimeout(job.timer);
    job.timer = setTimeout(() => { job.timer = undefined; this.update(); }, Math.max(0, delay));
    job.timer.unref?.();
  }

  private armQuiet() {
    if (this.quietTimer) return;
    const check = () => {
      const remaining = this.lastInput + this.budgets.quietMs - this.now();
      if (remaining > 0) { this.quietTimer = setTimeout(check, remaining); this.quietTimer.unref?.(); return; }
      this.quietTimer = undefined;
      this.inputActive = false;
      this.update();
    };
    this.quietTimer = setTimeout(check, this.budgets.quietMs);
    this.quietTimer.unref?.();
  }

  private armTurnTimer() {
    if (this.turnTimer) return;
    const check = () => {
      this.turnTimer = undefined;
      const now = this.now();
      let ended = false;
      for (const [id, at] of this.turns) if (now - at >= this.budgets.turnStaleMs) { this.turns.delete(id); ended = true; this.log(`turn stale ${id.slice(-8)}`); }
      if (this.turns.size) {
        const oldest = Math.min(...this.turns.values());
        this.turnTimer = setTimeout(check, Math.max(1, oldest + this.budgets.turnStaleMs - now));
        this.turnTimer.unref?.();
      }
      if (ended && !this.turns.size) this.update();
    };
    this.turnTimer = setTimeout(check, this.budgets.turnStaleMs);
    this.turnTimer.unref?.();
  }

  private log(line: string) { (this.options.log ?? (value => console.info(value)))(`[background-work] ${line}`); }
}

const key = Symbol.for("legalwork.backgroundWork");

function shared(): BackgroundWork {
  const existing: unknown = Reflect.get(globalThis, key);
  if (existing instanceof BackgroundWork) return existing;
  const created = new BackgroundWork();
  // The desktop main process (recorder, window input) reaches the same instance through this key.
  Reflect.set(globalThis, key, created);
  return created;
}

/** The process-wide scheduler. */
export function backgroundWork(): BackgroundWork { return shared(); }

// Registered as soon as the server loads, so the desktop main process finds it before the first job.
shared();
