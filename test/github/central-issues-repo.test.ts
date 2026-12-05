/**
 * A central issues repo (`issues.repo`): the marker names the PR's repo, issues are matched to
 * a PR by repo + number, cross-repo text uses `owner/name#N`, and every issue call targets it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bugFingerprint, bugMarker, issueBelongsToPr, parseBugIssueBody, renderBugIssueBody } from "../../src/github/bug-issue-body.js";
import { closeIssue, createIssue, issueListPath, listBugIssuesForPr, listIssueEvents, parseBugIssueLines, updateIssue } from "../../src/github/bug-issues.js";
import { runGh, runGhJson } from "../../src/github/gh-cli.js";
import { editIssueLabels, ensureLabels } from "../../src/github/labels.js";
import { resetCommentLoginCache, upsertOwnMarkerComment } from "../../src/github/own-marker-comment.js";
import { crossRepoRef, issuesRepoFor, sameRepo } from "../../src/github/pr-ref.js";
import { renderPrSummary } from "../../src/github/pr-summary-comment.js";
import { verifyIssuesSequentially, type VerifyActions } from "../../src/verify-issues-sequentially.js";
import { sampleBug } from "./sample-bug-fixture.js";

vi.mock("../../src/github/gh-cli.js", async (orig) => ({ ...(await orig<object>()), runGh: vi.fn(async () => ""), runGhJson: vi.fn(async () => []) }));

const shop = { owner: "acme", repo: "shop", number: 12 };
const web = { owner: "acme", repo: "web", number: 12 };
const CENTRAL = "acme/bugs";
const fp = bugFingerprint(12, sampleBug());
/** Default mode (issues in the PR's own repo): the marker has no repo, as before central repos existed. */
const ownRepoBody = (): string => renderBugIssueBody(shop, sampleBug());

describe("bug marker", () => {
  it("writes the PR repo only in a central repo and parses both forms", () => {
    expect(bugMarker("acme/shop", 12, fp)).toBe(`<!-- aoa:bug repo=acme/shop pr=12 fp=${fp} -->`);
    expect(bugMarker(undefined, 12, fp)).toBe(`<!-- aoa:bug pr=12 fp=${fp} -->`);
    expect(parseBugIssueBody(renderBugIssueBody(shop, sampleBug(), CENTRAL))).toMatchObject({ repo: "acme/shop", pr: 12, fp });
    const old = parseBugIssueBody(ownRepoBody());
    expect(old).toMatchObject({ pr: 12, fp });
    expect(old).not.toHaveProperty("repo");
    expect(old?.bug).toEqual(sampleBug());
  });

  it("default-mode bodies carry no repo, exactly like the format before central repos", () => {
    expect(ownRepoBody()).toContain(`<!-- aoa:bug pr=12 fp=${fp} -->`);
    expect(ownRepoBody()).not.toContain("repo=");
    expect(renderBugIssueBody(shop, sampleBug(), "ACME/Shop")).not.toContain("repo=");
  });

  it("keeps the fingerprint independent of the repo, so re-predicts update older issues", () => {
    expect(parseBugIssueBody(renderBugIssueBody(web, sampleBug()))?.fp).toBe(fp);
  });
});

describe("issueBelongsToPr", () => {
  it("needs the same PR number and the same repo (case-insensitive)", () => {
    expect(issueBelongsToPr({ repo: "Acme/Shop", pr: 12 }, shop, CENTRAL)).toBe(true);
    expect(issueBelongsToPr({ repo: "acme/web", pr: 12 }, shop, CENTRAL)).toBe(false);
    expect(issueBelongsToPr({ repo: "acme/shop", pr: 13 }, shop, CENTRAL)).toBe(false);
  });

  it("counts a marker without a repo only when the issues live in the PR's own repo", () => {
    expect(issueBelongsToPr({ pr: 12 }, shop, "acme/shop")).toBe(true);
    expect(issueBelongsToPr({ pr: 12 }, shop, "ACME/shop")).toBe(true);
    expect(issueBelongsToPr({ pr: 12 }, shop, CENTRAL)).toBe(false);
  });

  it("default mode keeps matching a PR repo's issues after the repo is renamed or transferred", () => {
    const renamed = { owner: "acme-labs", repo: "storefront", number: 12 };
    const meta = parseBugIssueBody(ownRepoBody())!;
    expect(issueBelongsToPr(meta, renamed, "acme-labs/storefront")).toBe(true);
    const line = JSON.stringify({ number: 4, title: "t", body: ownRepoBody(), state: "open", url: "u", labels: ["bug-first"], isPr: false });
    expect(parseBugIssueLines(line, renamed, "acme-labs/storefront").map((i) => i.number)).toEqual([4]);
  });

  it("splits one central listing between two repos with the same PR number", () => {
    const line = (number: number, body: string) => JSON.stringify({ number, title: `t${number}`, body, state: "open", url: `u${number}`, labels: ["bug-first"], isPr: false });
    const out = [
      line(1, renderBugIssueBody(shop, sampleBug(), CENTRAL)),
      line(2, renderBugIssueBody(web, sampleBug(), CENTRAL)),
      line(3, ownRepoBody()),
    ].join("\n");
    expect(parseBugIssueLines(out, shop, CENTRAL).map((i) => i.number)).toEqual([1]);
    expect(parseBugIssueLines(out, web, CENTRAL).map((i) => i.number)).toEqual([2]);
    // In the PR's own repo, the issue without a repo still belongs to the PR.
    expect(parseBugIssueLines(out, shop, "acme/shop").map((i) => i.number)).toEqual([1, 3]);
  });
});

describe("cross-repo references", () => {
  it("resolves the issues repo from config, defaulting to the PR repo", () => {
    expect(issuesRepoFor({}, shop)).toBe("acme/shop");
    expect(issuesRepoFor({ issues: {} }, shop)).toBe("acme/shop");
    expect(issuesRepoFor({ issues: { repo: CENTRAL } }, shop)).toBe(CENTRAL);
    expect(sameRepo("Acme/Shop", "acme/shop")).toBe(true);
    expect(crossRepoRef("acme/shop", "ACME/SHOP", 5)).toBe("#5");
    expect(crossRepoRef("acme/shop", CENTRAL, 5)).toBe("acme/bugs#5");
  });

  it("names the PR as owner/repo#N in a central issue body, #N in the PR's own repo", () => {
    expect(renderBugIssueBody(shop, sampleBug(), CENTRAL)).toContain("Predicted by **army-of-ants** for PR acme/shop#12.");
    expect(renderBugIssueBody(shop, sampleBug(), "acme/shop")).toContain("Predicted by **army-of-ants** for PR #12.");
    expect(renderBugIssueBody(shop, sampleBug())).toContain("for PR #12.");
  });

  it("references central issues as owner/name#n in the PR summary, #n otherwise", () => {
    const entries = [{ issue: 101, bug: sampleBug(), status: "predicted" as const }];
    expect(renderPrSummary(entries, { pr: "acme/shop", issues: CENTRAL })).toContain("- [ ] acme/bugs#101 edge-case orders Checkout accepts zero quantity (high)");
    expect(renderPrSummary(entries, { pr: "acme/shop", issues: "acme/shop" })).toBe(renderPrSummary(entries));
    expect(renderPrSummary(entries)).toContain("- [ ] #101 edge-case");
  });
});

describe("issue helpers target the issues repo", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetCommentLoginCache();
    vi.stubEnv("AOA_GITHUB_LOGIN", "aoa-bot");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("lists, creates, edits, closes and reads events in the given repo", async () => {
    vi.mocked(runGh).mockResolvedValueOnce("");
    await listBugIssuesForPr(CENTRAL, shop);
    vi.mocked(runGh).mockResolvedValueOnce("https://github.com/acme/bugs/issues/42\n");
    expect(await createIssue(CENTRAL, "t", "b", ["bug-first"])).toBe(42);
    await updateIssue(CENTRAL, 42, "t", "b", ["predicted"]);
    await closeIssue(CENTRAL, 42);
    await listIssueEvents(CENTRAL, 42);
    const calls = vi.mocked(runGh).mock.calls.map(([a]) => a);
    expect(calls[0]!.slice(0, 3)).toEqual(["api", "--paginate", issueListPath(CENTRAL)]);
    expect(issueListPath(CENTRAL)).toMatch(/^repos\/acme\/bugs\/issues\?/);
    expect(calls[1]!.slice(0, 4)).toEqual(["issue", "create", "-R", CENTRAL]);
    expect(calls[2]!.slice(0, 5)).toEqual(["issue", "edit", "42", "-R", CENTRAL]);
    expect(calls[3]).toEqual(["issue", "close", "42", "-R", CENTRAL, "--reason", "not planned"]);
    expect(calls[4]![2]).toBe("repos/acme/bugs/issues/42/events?per_page=100");
  });

  it("ensures and edits labels in the given repo", async () => {
    vi.mocked(runGhJson).mockResolvedValueOnce([]);
    await ensureLabels(CENTRAL);
    await editIssueLabels(CENTRAL, 42, ["bug-confirmed"], ["predicted"]);
    expect(vi.mocked(runGhJson).mock.calls[0]![0].slice(0, 4)).toEqual(["label", "list", "-R", CENTRAL]);
    const calls = vi.mocked(runGh).mock.calls.map(([a]) => a);
    expect(calls.filter((a) => a[0] === "label").every((a) => a[3] === "-R" && a[4] === CENTRAL)).toBe(true);
    expect(calls.at(-1)).toEqual(["issue", "edit", "42", "-R", CENTRAL, "--add-label", "bug-confirmed", "--remove-label", "predicted"]);
  });

  it("posts and edits marker comments in the given repo", async () => {
    vi.mocked(runGh).mockResolvedValueOnce("");
    expect(await upsertOwnMarkerComment(CENTRAL, 42, "<!-- m -->", "body")).toBe("created");
    vi.mocked(runGh).mockResolvedValueOnce(JSON.stringify({ id: 7, body: "<!-- m -->", login: "aoa-bot" }));
    expect(await upsertOwnMarkerComment(CENTRAL, 42, "<!-- m -->", "body")).toBe("updated");
    const calls = vi.mocked(runGh).mock.calls.map(([a]) => a);
    expect(calls[0]![1]).toBe("repos/acme/bugs/issues/42/comments");
    expect(calls[1]!.slice(0, 4)).toEqual(["api", "-X", "POST", "repos/acme/bugs/issues/42/comments"]);
    expect(calls[3]!.slice(0, 4)).toEqual(["api", "-X", "PATCH", "repos/acme/bugs/issues/comments/7"]);
  });
});

describe("verify log lines", () => {
  it("name issues with the given issueRef, #N by default", async () => {
    const lines: string[] = [];
    const actions: VerifyActions = {
      verify: async () => { throw new Error("claude missing"); },
      renderComment: () => "", comment: async () => undefined, editLabels: async () => undefined, close: async () => undefined,
      log: (l) => void lines.push(l),
    };
    const central = await verifyIssuesSequentially([{ number: 5, bug: sampleBug() }], actions, { dryRun: true, issueRef: (n) => `acme/bugs#${n}` });
    expect(central.failures).toEqual(["acme/bugs#5: verifier failed: claude missing"]);
    expect(lines[0]).toMatch(/^\[aoa\] acme\/bugs#5: verifier failed/);
    const own = await verifyIssuesSequentially([{ number: 5, bug: sampleBug() }], actions, { dryRun: true });
    expect(own.failures).toEqual(["#5: verifier failed: claude missing"]);
  });
});
