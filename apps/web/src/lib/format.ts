/** Display formatting. Pure functions (unit-tested in format.test.ts). */

const usdFmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usdSmallFmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 4, maximumFractionDigits: 4 });
const intFmt = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

function toNum(n: number | string | null | undefined): number | null {
  if (n === null || n === undefined || n === "") return null;
  const v = typeof n === "string" ? Number(n) : n;
  return Number.isFinite(v) ? v : null;
}

/** "$1.36"; sub-cent amounts keep 4 decimals ("$0.0034"). null → "—". */
export function usd(n: number | string | null | undefined): string {
  const v = toNum(n);
  if (v === null) return "—";
  return v !== 0 && Math.abs(v) < 0.01 ? usdSmallFmt.format(v) : usdFmt.format(v);
}

/** "6,252". */
export function int(n: number | string | null | undefined): string {
  const v = toNum(n);
  return v === null ? "—" : intFmt.format(v);
}

/** Ratio → percent: pct(0.4123) = "41%", pct(0.4123, 1) = "41.2%". */
export function pct(ratio: number | null | undefined, digits = 0): string {
  const v = toNum(ratio);
  return v === null ? "—" : `${(v * 100).toFixed(digits)}%`;
}

/** Signed percent change from a ratio: signedPct(-0.218) = "−21.8%", signedPct(0.05) = "+5.0%". */
export function signedPct(ratio: number | null | undefined, digits = 1): string {
  const v = toNum(ratio);
  if (v === null) return "—";
  const s = `${Math.abs(v * 100).toFixed(digits)}%`;
  return v > 0 ? `+${s}` : v < 0 ? `−${s}` : s;
}

/** "3 min ago", "in 2 days", "just now". */
export function relTime(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "never";
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "—";
  const diff = t - now.getTime();
  const abs = Math.abs(diff);
  if (abs < 45_000) return "just now";
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["year", 365 * 86_400_000],
    ["month", 30 * 86_400_000],
    ["week", 7 * 86_400_000],
    ["day", 86_400_000],
    ["hour", 3_600_000],
    ["minute", 60_000],
  ];
  const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  for (const [unit, ms] of units) {
    if (abs >= ms || unit === "minute") return rtf.format(Math.round(diff / ms), unit);
  }
  return "just now";
}

/** "Dec 4, 2026, 13:50". */
export function dateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
}

/** First 7 characters of a git SHA (or any id). */
export function shortSha(s: string | null | undefined, n = 7): string {
  return s ? s.slice(0, n) : "—";
}

/** Evidence and CMS references may become links only when they resolve to a public web URL scheme. */
export function externalHttpUrl(value: string, base?: string): string | null {
  try {
    if (!value.trim()) return null;
    const url = new URL(value, base);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

/** Return a website path for display. */
export function pathOf(url: string | null | undefined): string {
  if (!url) return "—";
  try {
    const u = new URL(url);
    return u.pathname || "/";
  } catch {
    return url;
  }
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 950 → "950 ms", 4_026 → "4.0 s", 302_992 → "5 min 3 s". */
export function duration(ms: number | null | undefined): string {
  const v = toNum(ms);
  if (v === null) return "—";
  if (v < 1000) return `${Math.round(v)} ms`;
  if (v < 60_000) return `${(v / 1000).toFixed(1)} s`;
  const m = Math.floor(v / 60_000);
  const s = Math.round((v % 60_000) / 1000);
  return s ? `${m} min ${s} s` : `${m} min`;
}

/** Truncate to n characters with an ellipsis. */
export function truncate(s: string | null | undefined, n: number): string {
  if (!s) return "";
  return s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1)).trimEnd()}…`;
}

/** "awaiting_approval" → "Awaiting approval". */
export function humanize(s: string | null | undefined): string {
  if (!s) return "";
  const t = s.replace(/[_-]+/g, " ").trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** Singular/plural: plural(1, "hunk") = "1 hunk", plural(3, "hunk") = "3 hunks". */
export function plural(n: number, word: string, pluralWord = `${word}s`): string {
  return `${int(n)} ${n === 1 ? word : pluralWord}`;
}
