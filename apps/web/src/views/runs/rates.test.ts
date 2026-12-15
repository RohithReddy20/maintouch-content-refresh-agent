import { describe, expect, it } from "vitest";
import { priceTokens } from "./rates";

const pilot = { inputTokens: 40859, outputTokens: 1156, cacheReadTokens: 0, cacheWriteTokens: 0 };
const rates = { inputTokens: "1.25", outputTokens: "10" };

describe("local API rate comparison", () => {
  it("reproduces the four recorded pilot calls with user-supplied reference prices", () => {
    const result = priceTokens(pilot, rates);
    expect(result).toMatchObject({ tokens: 42015, total: "$0.06263375" });
    expect(result.lines.map(l => l.cost)).toEqual(["$0.05107375", "$0.00", "$0.00", "$0.01156"]);
  });

  it("includes each non-overlapping cache category once, requiring even a zero rate to be explicit", () => {
    const counts = { inputTokens: 40, outputTokens: 2, cacheReadTokens: 50, cacheWriteTokens: 10 };
    expect(priceTokens(counts, rates).total).toBeNull();
    expect(priceTokens(counts, { ...rates, cacheReadTokens: ".2", cacheWriteTokens: "0" })).toMatchObject({
      tokens: 102, total: "$0.00008",
    });
  });

  it("never infers free usage from missing counts or blank and invalid rates", () => {
    for (const inputTokens of ["", " ", "-1", "1,000", "Infinity", "1e2", "1.2.3", ".0000000001"]) {
      expect(priceTokens(pilot, { ...rates, inputTokens }).total).toBeNull();
    }
    expect(priceTokens({ ...pilot, inputTokens: 0, outputTokens: 0 }, rates).total).toBeNull();
    expect(priceTokens(pilot, { inputTokens: "0", outputTokens: "0" }).total).toBe("$0.00");
    expect(priceTokens({ ...pilot, inputTokens: 1, outputTokens: 0 }, { inputTokens: ".000000001" }).total).toBe("$0.000000000000001");
  });
});
