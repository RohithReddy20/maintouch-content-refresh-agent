/** Small serialization helpers shared by the query modules (dates → ISO strings, money rounding, labels). */
import type { GscSource } from "@maintouch/shared";
import { cooldownStartedAt } from "../refresh/cooldown.js";

export const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

export const usd = (x: number): number => Number(x.toFixed(6));

export const GSC_MODE_LABELS: Record<GscSource, string> = {
  fixture_replay: "Fixture Replay",
  live_oauth: "Live GSC OAuth",
};

export const gscModeLabel = (mode: GscSource): string => GSC_MODE_LABELS[mode];

const DAY_MS = 86_400_000;

export interface CooldownStatus {
  lastPublishedAt: string | null;
  lastNoChangeAt: string | null;
  cooldownDays: number;
  cooldownEndsAt: string | null;
  inCooldown: boolean;
  daysRemaining: number;
}

export function cooldownStatus(lastPublishedAt: Date | null, cooldownDays: number, now = new Date(), assessedAt: Date | null = null): CooldownStatus {
  const since = cooldownStartedAt(lastPublishedAt, assessedAt);
  if (!since) return { lastPublishedAt: null, lastNoChangeAt: null, cooldownDays, cooldownEndsAt: null, inCooldown: false, daysRemaining: 0 };
  const ends = new Date(since.getTime() + cooldownDays * DAY_MS);
  const remainingMs = ends.getTime() - now.getTime();
  return {
    lastPublishedAt: iso(lastPublishedAt),
    lastNoChangeAt: iso(assessedAt),
    cooldownDays,
    cooldownEndsAt: ends.toISOString(),
    inCooldown: remainingMs > 0,
    daysRemaining: remainingMs > 0 ? Math.ceil(remainingMs / DAY_MS) : 0,
  };
}

/** Escape LIKE/ILIKE wildcards in user input. */
export const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (m) => `\\${m}`);

/**
 * Total for a `count(*) over()` page: taken from the first row; when the page is past the end (no rows, offset > 0)
 * the window total is unavailable, so fall back to an explicit count.
 */
export async function windowTotal(rows: { total: number }[], offset: number, count: () => Promise<number>): Promise<number> {
  if (rows[0]) return rows[0].total;
  return offset > 0 ? count() : 0;
}
