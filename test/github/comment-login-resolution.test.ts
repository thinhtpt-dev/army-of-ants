import { afterEach, describe, expect, it, vi } from "vitest";
import { runGh } from "../../src/github/gh-cli.js";
import { currentCommentLogin, resetCommentLoginCache } from "../../src/github/own-marker-comment.js";

vi.mock("../../src/github/gh-cli.js", async (orig) => ({ ...(await orig<object>()), runGh: vi.fn() }));

afterEach(() => {
  resetCommentLoginCache();
  vi.mocked(runGh).mockReset();
});

describe("currentCommentLogin", () => {
  it("prefers AOA_GITHUB_LOGIN without calling gh", async () => {
    await expect(currentCommentLogin({ AOA_GITHUB_LOGIN: " my-app[bot] " })).resolves.toBe("my-app[bot]");
    expect(runGh).not.toHaveBeenCalled();
  });

  it("uses gh api user for user tokens", async () => {
    vi.mocked(runGh).mockResolvedValue("octocat\n");
    await expect(currentCommentLogin({})).resolves.toBe("octocat");
  });

  it("requires AOA_GITHUB_LOGIN for app tokens, even inside GitHub Actions", async () => {
    vi.mocked(runGh).mockRejectedValue(new Error("gh: Resource not accessible by integration (HTTP 403)"));
    await expect(currentCommentLogin({ GITHUB_ACTIONS: "true" })).rejects.toThrow(/AOA_GITHUB_LOGIN/);
  });

  it("does not cache a failure", async () => {
    vi.mocked(runGh).mockRejectedValueOnce(new Error("network down")).mockResolvedValueOnce("octocat");
    await expect(currentCommentLogin({})).rejects.toThrow(/network down/);
    await expect(currentCommentLogin({})).resolves.toBe("octocat");
  });
});
