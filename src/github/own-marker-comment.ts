/**
 * Create-or-edit for comments aoa owns, identified by a hidden HTML marker AND an
 * exact author login. Used for the PR summary and the per-issue verdict comment so
 * re-runs edit aoa's comment instead of posting duplicates, and never touch a
 * comment written (or quoted) by anyone else, including other bots.
 */
import { runGh } from "./gh-cli.js";
import { repoSlug, type PrRef } from "./pr-ref.js";

/** Login aoa posts as when the token is the GitHub Actions GITHUB_TOKEN. */
export const ACTIONS_BOT_LOGIN = "github-actions[bot]";

let cachedLogin: Promise<string> | undefined;

/** Resets the per-process login cache (tests). */
export function resetCommentLoginCache(): void {
  cachedLogin = undefined;
}

/**
 * The exact login comments are authored by, as the REST API reports it in
 * `comment.user.login` (bots keep their `[bot]` suffix):
 * 1. `AOA_GITHUB_LOGIN` when set (required for custom GitHub App tokens, e.g. `my-app[bot]`);
 * 2. `gh api user` for user tokens;
 * 3. `github-actions[bot]` when `gh api user` is refused to an integration token inside GitHub Actions.
 */
export function currentCommentLogin(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const override = env.AOA_GITHUB_LOGIN?.trim();
  if (override) return Promise.resolve(override);
  cachedLogin ??= lookupLogin(env).catch((e: unknown) => {
    cachedLogin = undefined; // a transient failure must not stick for the whole process
    throw e;
  });
  return cachedLogin;
}

async function lookupLogin(env: NodeJS.ProcessEnv): Promise<string> {
  let out: string;
  try {
    out = await runGh(["api", "user", "--jq", ".login"]);
  } catch (e) {
    // Only the "integration token" answer means "we are an app"; anything else (network, auth) is a real error.
    if (!/HTTP 403|Resource not accessible by integration/i.test(String(e))) throw e;
    if (env.GITHUB_ACTIONS === "true") return ACTIONS_BOT_LOGIN;
    throw new Error("cannot tell which GitHub account aoa posts as (`gh api user` is refused to app tokens); set AOA_GITHUB_LOGIN to the exact login, e.g. my-app[bot]");
  }
  const login = out.trim();
  if (!login) throw new Error("gh api user returned an empty login");
  return login;
}

/** jq filter: one compact JSON object per comment across all pages. */
export const COMMENT_LIST_JQ = ".[] | {id, body, login: .user.login}";

/** Last comment in `--jq` line output that carries `marker` and was written by exactly `login`. */
export function findOwnMarkerCommentId(out: string, marker: string, login: string): number | undefined {
  let found: number | undefined;
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    const c = JSON.parse(line) as { id: number; body: string | null; login: string | null };
    if (c.body?.includes(marker) && c.login === login) found = c.id;
  }
  return found;
}

/** Edits aoa's own marker comment on issue/PR `number`, or creates one. Returns which happened. */
export async function upsertOwnMarkerComment(ref: PrRef, number: number, marker: string, body: string): Promise<"created" | "updated"> {
  const base = `repos/${repoSlug(ref)}/issues/${number}/comments`;
  const login = await currentCommentLogin();
  const out = await runGh(["api", base, "--paginate", "--jq", COMMENT_LIST_JQ]);
  const existingId = findOwnMarkerCommentId(out, marker, login);
  const input = JSON.stringify({ body });
  if (existingId !== undefined) {
    await runGh(["api", "-X", "PATCH", `repos/${repoSlug(ref)}/issues/comments/${existingId}`, "--input", "-"], { input });
    return "updated";
  }
  await runGh(["api", "-X", "POST", base, "--input", "-"], { input });
  return "created";
}
