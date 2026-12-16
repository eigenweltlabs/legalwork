// Where the data service runs, and how the updater replaces it there.

/**
 * One way to swap the data service: Docker on the firm's machine, or Cloud Run.
 * `Handle` is what a swap leaves to keep or undo it.
 */
export interface Backend<Handle = unknown> {
  /** Fetches the image (a pull, or nothing where the platform pulls it). */
  prepare(image: string): Promise<void>;
  /** Starts the data service on the image; returns what it takes to go back. */
  swap(image: string): Promise<Handle>;
  /** False once the new data service is known to have failed (it exited, say): no use waiting. */
  alive(handle: Handle): Promise<boolean>;
  /** Keeps the new one: the previous one goes. */
  finish(handle: Handle, image: string, version: string): Promise<void>;
  /** Runs the previous one again. */
  rollBack(handle: Handle): Promise<void>;
}
