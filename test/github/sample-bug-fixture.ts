/** Shared PredictedBug fixture for GitHub-layer and pipeline tests. */
import type { PredictedBug } from "../../src/types.js";

export const sampleBug = (over: Partial<PredictedBug> = {}): PredictedBug => ({
  title: "Checkout accepts zero quantity",
  type: "edge-case",
  severity: "high",
  service: "orders",
  rationale: "Validation `qty > 0` was removed in ```handler```.",
  evidence: ["src/orders/create.ts:42"],
  repro: [{ kind: "http", service: "orders", target: "/api/orders", action: 'POST {"qty":0}', expectBug: "201 Created" }],
  expected: "400 Bad Request",
  ...over,
});
