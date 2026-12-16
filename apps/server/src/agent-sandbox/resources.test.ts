import { expect, test } from "bun:test";
import { cpus } from "node:os";
import { multiSessionHost, vmResources, WARM_IDLE_MS } from "./resources.js";

const GiB = 1024 ** 3;

test("VM capacity leaves host headroom and does not depend on the number of chats", () => {
  expect(Number.isInteger(vmResources().cpus)).toBe(true);
  expect(vmResources().cpus).toBeGreaterThan(0);
  // CI also runs on Windows Server, which counts as a multi-session host.
  expect(vmResources(1, 4 * GiB, false, {})).toEqual({ cpus: 1, memoryMiB: 2048 });
  expect(vmResources(2, 4 * GiB, false, {})).toEqual({ cpus: 2, memoryMiB: 2048 });
  expect(vmResources(4, 8 * GiB, false, {})).toEqual({ cpus: 2, memoryMiB: 2048 });
  expect(vmResources(14, 24 * GiB, false, {})).toEqual({ cpus: 7, memoryMiB: 6144 });
  expect(vmResources(64, 128 * GiB, false, {})).toEqual({ cpus: 8, memoryMiB: 8192 });
  expect(WARM_IDLE_MS).toBeGreaterThanOrEqual(5 * 60_000);
});

test("terminal servers give each user's VM at most 2 CPUs and 4 GiB", () => {
  expect(multiSessionHost("win32", "Windows Server 2022 Datacenter")).toBe(true);
  expect(multiSessionHost("win32", "Windows 11 Enterprise multi-session")).toBe(true);
  expect(multiSessionHost("win32", "Windows 10 Enterprise for Virtual Desktops")).toBe(true);
  expect(multiSessionHost("win32", "Windows 11 Pro")).toBe(false);
  expect(multiSessionHost("linux", "Windows Server 2022 Datacenter")).toBe(false);
  expect(vmResources(16, 64 * GiB, true, {})).toEqual({ cpus: 2, memoryMiB: 4096 });
  expect(vmResources(6, 12 * GiB, true, {})).toEqual({ cpus: 2, memoryMiB: 3072 });
  expect(vmResources(1, 8 * GiB, true, {})).toEqual({ cpus: 1, memoryMiB: 2048 });
});

test("administrators can set the VM size within host limits", () => {
  const env = { LEGALWORK_SANDBOX_VM_CPUS: "4", LEGALWORK_SANDBOX_VM_MEMORY_MIB: " 6144 " };
  expect(vmResources(16, 64 * GiB, true, env)).toEqual({ cpus: 4, memoryMiB: 6144 });
  expect(vmResources(2, 8 * GiB, false, { LEGALWORK_SANDBOX_VM_CPUS: "16", LEGALWORK_SANDBOX_VM_MEMORY_MIB: "65536" })).toEqual({ cpus: 2, memoryMiB: 4096 });
  expect(vmResources(16, 64 * GiB, false, { LEGALWORK_SANDBOX_VM_CPUS: "0", LEGALWORK_SANDBOX_VM_MEMORY_MIB: "512" })).toEqual({ cpus: 1, memoryMiB: 2048 });
  for (const value of ["", "auto", "-1", "2.5", "3e3"]) {
    expect(vmResources(16, 64 * GiB, true, { LEGALWORK_SANDBOX_VM_CPUS: value, LEGALWORK_SANDBOX_VM_MEMORY_MIB: value })).toEqual({ cpus: 2, memoryMiB: 4096 });
  }
});

test("an invalid parallelism report falls back to the OS core count", () => {
  const expected = vmResources(Math.max(1, cpus().length), 8 * 1024 ** 3);
  for (const count of [NaN, Infinity, -Infinity, 0, -1, 1.5]) {
    expect(vmResources(count, 8 * 1024 ** 3)).toEqual(expected);
  }
});
