// Repo patterns, shared by the MCP answers, the event stream and the fleet-stream CLI. Pure and
// dependency-free (the CLI imports it under its two grants).

/** `owner/name`, or `name` for any owner. Case-insensitive. */
export function repoMatches(filter: string, repo: string): boolean {
  const f = filter.toLowerCase();
  const r = repo.toLowerCase();
  return r === f || r.endsWith(`/${f}`);
}

/** Linear-time glob match where `*` and `?` match any character except `/`. */
function matchNoSlash(pattern: string, text: string): boolean {
  let pi = 0, ti = 0, star = -1, match = 0;
  while (ti < text.length) {
    if (
      pi < pattern.length &&
      (pattern[pi] === text[ti] || (pattern[pi] === "?" && text[ti] !== "/"))
    ) {
      pi++;
      ti++;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      star = pi++;
      match = ti;
    } else if (star !== -1 && text[match] !== "/") {
      pi = star + 1;
      ti = ++match;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi++;
  return pi === pattern.length;
}

/**
 * A repo pattern: `owner/name` or just `name` (any owner), with `*` (any run of characters but
 * `/`) and `?` globs (`acme/web-*`, `*-rs-*`). Case-insensitive; without a glob it is
 * {@linkcode repoMatches}. An empty repo (a pool or fleet line) matches no pattern.
 */
export function repoGlob(pattern: string, repo: string): boolean {
  if (!repo) return false;
  if (!/[*?]/.test(pattern)) return repoMatches(pattern, repo);
  const p = pattern.toLowerCase();
  const r = repo.toLowerCase();
  if (p.includes("/")) return matchNoSlash(p, r);
  const slash = r.indexOf("/");
  return matchNoSlash(p, slash >= 0 ? r.slice(slash + 1) : r);
}
