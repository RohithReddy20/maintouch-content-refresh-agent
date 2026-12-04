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
  // RFC 9309 §2.2.1: case-insensitive match of the product token (first matching group wins).
  const exact = robots.groups.find((g) => g.agents.some((a) => a !== "*" && a === product));
  if (exact) return exact;
  // Merge all "*" groups (robots files sometimes repeat the wildcard group).
  const star = robots.groups.filter((g) => g.agents.includes("*"));
  if (star.length === 0) return null;
  return {
    agents: ["*"],
    rules: star.flatMap((g) => g.rules),
    crawlDelaySec: star.find((g) => g.crawlDelaySec !== null)?.crawlDelaySec ?? null,
  };
}

function patternToRegExp(pattern: string): RegExp {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const escaped = body
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}${anchored ? "$" : ""}`);
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Is `pathWithQuery` (e.g. "/blogs/x?y=1") allowed for `userAgent`? */
export function isAllowed(robots: Robots, userAgent: string, pathWithQuery: string): boolean {
  const group = selectGroup(robots, userAgent);
  if (!group) return true;
  const target = safeDecode(pathWithQuery || "/");
  let best: { allow: boolean; len: number } | null = null;
  for (const r of group.rules) {
    const re = patternToRegExp(safeDecode(r.pattern));
    if (!re.test(target)) continue;
    const len = r.pattern.length;
    if (!best || len > best.len || (len === best.len && r.allow && !best.allow)) best = { allow: r.allow, len };
  }
  return best ? best.allow : true;
}

export function crawlDelayMs(robots: Robots, userAgent: string): number | null {
  const g = selectGroup(robots, userAgent);
  return g?.crawlDelaySec != null ? Math.round(g.crawlDelaySec * 1000) : null;
}
