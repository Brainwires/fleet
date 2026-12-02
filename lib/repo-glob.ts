// Repo patterns, shared by the MCP answers, the event stream and the fleet-stream CLI. Pure and
// dependency-free (the CLI imports it under its two grants).

/** `owner/name`, or `name` for any owner. Case-insensitive. */
export function repoMatches(filter: string, repo: string): boolean {
  const f = filter.toLowerCase();
  const r = repo.toLowerCase();
  return r === f || r.endsWith(`/${f}`);
}

const globCache = new Map<string, RegExp>();

/**
 * A repo pattern: `owner/name` or just `name` (any owner), with `*` (any run of characters but
 * `/`) and `?` globs (`acme/web-*`, `*-rs-*`). Case-insensitive; without a glob it is
 * {@linkcode repoMatches}. An empty repo (a pool or fleet line) matches no pattern.
 */
export function repoGlob(pattern: string, repo: string): boolean {
  if (!repo) return false;
  if (!/[*?]/.test(pattern)) return repoMatches(pattern, repo);
  let re = globCache.get(pattern);
  if (!re) {
    const body = pattern.toLowerCase().split("").map((c) =>
      c === "*" ? "[^/]*" : c === "?" ? "[^/]" : c.replace(/[.+^${}()|[\]\\]/g, "\\$&")
    ).join("");
    re = new RegExp(pattern.includes("/") ? `^${body}$` : `^(?:[^/]+/)?${body}$`);
    if (globCache.size > 200) globCache.clear();
    globCache.set(pattern, re);
  }
  return re.test(repo.toLowerCase());
}
