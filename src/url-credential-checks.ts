/**
 * URL checks applied at config load (and to existing KB mirrors). Credentials
 * must never sit in config URLs: a git URL is stored verbatim in the mirror's
 * `.git/config`, which lives inside the predict model's readable working dir.
 */

const HAS_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

/**
 * Returns why a git remote URL carries credentials, or undefined when it is clean.
 * - http(s)/ftp(s): any userinfo (`user:pass@` or a bare token `ghp_x@`) is a credential.
 * - ssh/git and other schemes: a username (e.g. `ssh://git@host/...`) is fine, a password is not.
 * - scp-like (`git@host:org/repo.git`) and local paths cannot carry a password.
 */
export function gitUrlCredentialProblem(raw: string): string | undefined {
  const url = raw.trim();
  if (!HAS_SCHEME.test(url)) return undefined;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined; // not URL-shaped; git will report it if it is unusable
  }
  const webScheme = /^(https?|ftps?):$/i.test(u.protocol);
  if (u.password || (webScheme && u.username)) {
    return "contains credentials; remove them and authenticate with `gh auth setup-git` or a git credential helper instead";
  }
  return undefined;
}

/** Returns why a service deployedUrl is unusable by the verifier, or undefined when it is fine. */
export function deployedUrlProblem(raw: string): string | undefined {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "is not a valid URL";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return `must be http(s), got ${u.protocol}`;
  if (u.username || u.password) return "must not contain credentials (user:pass@); the verifier's HTTP probe rejects them";
  return undefined;
}
