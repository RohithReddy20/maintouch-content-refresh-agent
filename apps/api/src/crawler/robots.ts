/**
 * Minimal RFC 9309 robots.txt parser.
 * - The group naming our product token (case-insensitive) applies; otherwise the merged "*" groups.
 * - Allow/Disallow support `*` wildcards and `$` end anchors; longest match wins, Allow wins ties.
 * - Crawl-delay (non-standard) and Sitemap lines are collected.
 */

export interface RobotsRule {
  allow: boolean;
  pattern: string;
}

export interface RobotsGroup {
  agents: string[];
  rules: RobotsRule[];
  crawlDelaySec: number | null;
}

export interface Robots {
  groups: RobotsGroup[];
  sitemaps: string[];
}

export function parseRobots(text: string): Robots {
  const groups: RobotsGroup[] = [];
  const sitemaps: string[] = [];
  let current: RobotsGroup | null = null;
  let lastWasAgent = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();

    if (key === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [], crawlDelaySec: null };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    if (key === "sitemap") {
      if (value) sitemaps.push(value);
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (key === "allow" || key === "disallow") {
      // An empty Disallow means "allow everything" — it contributes no rule.
      if (value === "") continue;
      current.rules.push({ allow: key === "allow", pattern: value });
    } else if (key === "crawl-delay") {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) current.crawlDelaySec = n;
    }
  }
  return { groups, sitemaps };
}

/** Pick the group that applies to `userAgent` (e.g. "MaintouchRefreshAgent/0.1 (...)"). */
export function selectGroup(robots: Robots, userAgent: string): RobotsGroup | null {
  const product = (userAgent.split("/")[0] ?? userAgent).trim().toLowerCase();
  // RFC 9309 §2.2.1 combines all matching groups before applying the longest matching rule.
  const exact = robots.groups.filter(g => g.agents.includes(product));
  const matches = exact.length ? exact : robots.groups.filter(g => g.agents.includes("*"));
  if (matches.length <= 1) return matches[0] ?? null;
  const delays = matches.flatMap(g => g.crawlDelaySec === null ? [] : [g.crawlDelaySec]);
  return {
    agents: [...new Set(matches.flatMap(g => g.agents))],
    rules: matches.flatMap(g => g.rules),
    crawlDelaySec: delays.length ? delays.reduce((a, b) => Math.max(a, b)) : null,
  };
}

/** Decode unreserved octets only. Encoded slashes and literal wildcard characters stay distinct. */
function normalizedOctets(text: string): string {
  return text.replace(/%[0-9a-f]{2}|[^\x00-\x7f]/giu, part => {
    if (part.startsWith("%")) {
      const ch = String.fromCharCode(Number.parseInt(part.slice(1), 16));
      return /^[a-z0-9._~-]$/i.test(ch) ? ch : part.toUpperCase();
    }
    return encodeURIComponent(part);
  });
}

/** Match the literal pieces in order. A site-supplied wildcard never becomes executable regex. */
function matchesPattern(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const parts = body.split("*");
  const prefix = parts[0]!;
  if (!path.startsWith(prefix)) return false;
  if (parts.length === 1) return !anchored || path === prefix;
  const suffix = parts.at(-1)!;
  const end = anchored ? path.length - suffix.length : path.length;
  if (anchored && (!path.endsWith(suffix) || end < prefix.length)) return false;
  let cursor = prefix.length;
  for (let i = 1; i < parts.length - 1; i++) {
    const part = parts[i]!;
    if (!part) continue;
    const index = path.indexOf(part, cursor);
    if (index < 0 || index + part.length > end) return false;
    cursor = index + part.length;
  }
  return anchored || path.indexOf(suffix, cursor) !== -1;
}

/** Is `pathWithQuery` (e.g. "/blogs/x?y=1") allowed for `userAgent`? */
export function isAllowed(robots: Robots, userAgent: string, pathWithQuery: string): boolean {
  const group = selectGroup(robots, userAgent);
  if (!group) return true;
  const target = normalizedOctets(pathWithQuery || "/");
  let best: { allow: boolean; len: number } | null = null;
  for (const r of group.rules) {
    const pattern = normalizedOctets(r.pattern);
    if (!matchesPattern(pattern, target)) continue;
    const len = pattern.length;
    if (!best || len > best.len || (len === best.len && r.allow && !best.allow)) best = { allow: r.allow, len };
  }
  return best ? best.allow : true;
}

export function crawlDelayMs(robots: Robots, userAgent: string): number | null {
  const g = selectGroup(robots, userAgent);
  return g?.crawlDelaySec != null ? Math.round(g.crawlDelaySec * 1000) : null;
}
