/**
 * Process-wide cleanup registry: temp dirs and detached child process groups
 * register a synchronous cleanup here so they are released on normal exit,
 * on `process.exit`, and on SIGINT/SIGTERM/SIGHUP (which would otherwise skip
 * every `finally` block and orphan Playwright/Chromium groups).
 */

type Cleanup = () => void;

const cleanups = new Set<Cleanup>();
let exitHookInstalled = false;

/** Exit codes follow the shell convention 128 + signal number. */
export const SIGNAL_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;

/** Runs every registered cleanup once (most recent first); a failing cleanup never blocks the others. */
export function runCleanups(): void {
  const pending = [...cleanups].reverse();
  cleanups.clear();
  for (const fn of pending) {
    try {
      fn();
    } catch {
      // best effort: the process is going away
    }
  }
}

/** Registers `fn` until the returned function is called (call it when the resource was released normally). */
export function registerCleanup(fn: Cleanup): () => void {
  if (!exitHookInstalled) {
    process.once("exit", runCleanups);
    exitHookInstalled = true;
  }
  cleanups.add(fn);
  return () => void cleanups.delete(fn);
}

/** Installs SIGINT/SIGTERM/SIGHUP handlers that run the cleanups, then exit with 130/143/129. */
export function installSignalCleanupHandlers(exit: (code: number) => void = (code) => process.exit(code)): void {
  for (const [signal, code] of Object.entries(SIGNAL_EXIT_CODES) as Array<[NodeJS.Signals, number]>) {
    process.once(signal, () => {
      runCleanups();
      exit(code);
    });
  }
}
