import type { CostTotals } from "$lib/api";

export const buckets = [
  ["inputTokens", "Uncached input"],
  ["cacheReadTokens", "Cache reads"],
  ["cacheWriteTokens", "Cache writes"],
  ["outputTokens", "Output"],
] as const;

type TokenField = (typeof buckets)[number][0];
type Counts = Pick<CostTotals, TokenField>;
export type Rates = Partial<Record<TokenField, string>>;

// Ledger inputs already exclude cache reads and writes. Carry nine decimal
// places in a rate per million, so one token costs an integer number of 10^-15 dollars.
const scale = 10n ** 15n;

function amount(value: bigint): string {
  const whole = (value / scale).toLocaleString("en-US");
  const fraction = String(value % scale).padStart(15, "0").replace(/0+$/, "").padEnd(2, "0");
  return "$" + whole + "." + fraction;
}

function rate(value: string): bigint | null {
  if (!/^(?:\d+(?:\.\d{0,9})?|\.\d{1,9})$/.test(value)) return null;
  const [whole, decimal = ""] = value.split(".");
  return BigInt((whole || "0") + decimal.padEnd(9, "0"));
}

export function priceTokens(counts: Counts, rates: Rates) {
  let sum = 0n;
  let tokens = 0;
  let incomplete = false;
  const lines = buckets.map(([key, label]) => {
    const count = counts[key];
    const raw = rates[key]?.trim() ?? "";
    const price = rate(raw);
    const invalid = count > 0 && raw !== "" && price === null;
    const valid = Number.isSafeInteger(count) && count >= 0;
    const cost = valid && (price !== null || count === 0) ? BigInt(count) * (price ?? 0n) : null;
    if (cost === null) incomplete = true;
    else sum += cost;
    tokens += count;
    return { key, label, count, invalid, cost: cost === null ? null : amount(cost) };
  });
  return { lines, tokens, total: incomplete || !tokens ? null : amount(sum) };
}
