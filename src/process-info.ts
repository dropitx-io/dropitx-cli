/**
 * What this process is, for the lock of a vault folder (src/vault/lock.ts): its id, and
 * whether a process with an id is running. The modules that lock do not read `process`
 * themselves; cli.ts and mcp-server.ts hand them this.
 */
import type { ProcessView } from "./vault/lock.js";

function running(pid: number): boolean {
  try {
    // Signal 0 checks for a process without touching it.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process is there, but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** This process as the lock sees it. */
export function thisProcess(): ProcessView {
  return { pid: process.pid, alive: running };
}
