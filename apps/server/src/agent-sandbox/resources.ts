import { execFile } from "node:child_process";
import { availableParallelism, cpus as hostCpus, freemem, totalmem, version } from "node:os";
import { promisify } from "node:util";

const exec = promisify(execFile);
export const WARM_IDLE_MS = 5 * 60_000;

/** Terminal servers (Windows Server, Enterprise multi-session) run a separate
 * LegalWork process, and therefore separate VMs, for each signed-in user.
 * On Windows, os.version() is the registry ProductName. */
export function multiSessionHost(platform = process.platform, product = version()): boolean {
  return platform === "win32" && /\bServer\b|multi-session|Virtual Desktops/i.test(product);
}

// A shared allowance, independent of how many chats are open. Leave capacity
// for the host and for the other network-capability VM if it is also running.
// Multi-session hosts get a smaller allowance per user. Administrators can set
// either value for the whole machine.
export function vmResources(cpus = availableParallelism(), memory = totalmem(), shared = multiSessionHost(),
  env: Record<string, string | undefined> = process.env) {
  // Bun can return undefined from availableParallelism after PDF processing.
  // Keep affinity-aware capacity when valid, otherwise use the OS core count.
  const cores = Number.isInteger(cpus) && cpus > 0 ? cpus : Math.max(1, hostCpus().length);
  const hostMiB = Math.floor(memory / 1024 ** 2);
  return { cpus: setting(env.LEGALWORK_SANDBOX_VM_CPUS, 1, cores) ?? Math.max(1, Math.min(shared ? 2 : 8, cores, Math.max(2, Math.floor(cores / 2)))),
    memoryMiB: setting(env.LEGALWORK_SANDBOX_VM_MEMORY_MIB, 2048, Math.max(2048, Math.floor(hostMiB / 2)))
      ?? Math.max(2048, Math.min(shared ? 4096 : 8192, Math.floor(hostMiB / 4))) };
}

function setting(value: string | undefined, min: number, max: number): number | undefined {
  return value?.trim().match(/^\d+$/) ? Math.min(max, Math.max(min, Number(value))) : undefined;
}

export async function hostNeedsMemory(): Promise<boolean> {
  if (process.platform === "darwin") {
    // macOS uses otherwise free RAM for caches. freemem() alone is not pressure.
    return exec("/usr/bin/memory_pressure", ["-Q"], { timeout: 2000 }).then(({ stdout }) => {
      const percentage = stdout.match(/System-wide memory free percentage:\s*(\d+)%/);
      return percentage !== null && Number(percentage[1]) < 10;
    }, () => false);
  }
  return freemem() < Math.max(512 * 1024 ** 2, totalmem() * 0.05);
}
