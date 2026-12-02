import { afterEach, describe, expect, it } from "vitest";
import { installSignalCleanupHandlers, registerCleanup, runCleanups } from "../src/process-cleanup-registry.js";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const before = new Map(SIGNALS.map((s) => [s, process.listeners(s)]));

afterEach(() => {
  // Drop only the handlers this test installed; the test runner's own handlers stay.
  for (const s of SIGNALS) for (const l of process.listeners(s)) if (!before.get(s)!.includes(l)) process.off(s, l);
  runCleanups();
});

describe("process cleanup registry", () => {
  it("runs registered cleanups once, newest first, skipping unregistered and surviving a throwing one", () => {
    const order: string[] = [];
    registerCleanup(() => order.push("temp dir"));
    const unregister = registerCleanup(() => order.push("released normally"));
    registerCleanup(() => {
      throw new Error("boom");
    });
    registerCleanup(() => order.push("child group"));
    unregister();
    runCleanups();
    runCleanups();
    expect(order).toEqual(["child group", "temp dir"]);
  });

  it.each([["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]] as const)("on %s runs cleanups, then exits %i", (signal, code) => {
    const exits: number[] = [];
    let cleaned = false;
    registerCleanup(() => (cleaned = true));
    installSignalCleanupHandlers((c) => exits.push(c));
    process.emit(signal, signal);
    expect(cleaned).toBe(true);
    expect(exits).toEqual([code]);
  });
});
