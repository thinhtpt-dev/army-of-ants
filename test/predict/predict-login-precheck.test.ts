import { afterEach, describe, expect, it, vi } from "vitest";
import { runGh, runGhJson } from "../../src/github/gh-cli.js";
import { resetCommentLoginCache } from "../../src/github/own-marker-comment.js";
import { runClaude } from "../../src/llm/claude-runner.js";
import { predictForPr } from "../../src/predict.js";
import type { ResolvedConfig } from "../../src/types.js";

vi.mock("../../src/github/gh-cli.js", async (orig) => ({ ...(await orig<object>()), runGh: vi.fn(async () => ""), runGhJson: vi.fn() }));
vi.mock("../../src/llm/claude-runner.js", async (orig) => ({ ...(await orig<object>()), runClaude: vi.fn() }));

afterEach(() => {
  resetCommentLoginCache();
  vi.unstubAllEnvs();
});

describe("predictForPr bot login precheck", () => {
  it("fails on an unknown login before reading the PR or running the model", async () => {
    vi.stubEnv("AOA_GITHUB_LOGIN", "");
    await expect(predictForPr({} as ResolvedConfig, "acme/shop#12", { dryRun: false })).rejects.toThrow(/login/);
    expect(runGhJson).not.toHaveBeenCalled();
    expect(runClaude).not.toHaveBeenCalled();
    expect(vi.mocked(runGh).mock.calls).toEqual([[["api", "user", "--jq", ".login"]]]);
  });
});
