import { describe, expect, it } from "vitest";
import { evidenceContext } from "./evidence-context.js";

describe("read-only evidence context", () => {
  it("shows only the matching line with its nearby conditions", () => {
    const quote = "Membership starts with a trial.";
    const source = "Company data.\n\nFor studios only. " + quote + " No card is needed.\n\nA different offer.";
    expect(evidenceContext(source, quote)).toEqual({ kind: "passage", before: "For studios only. ", after: " No card is needed." });
    expect(evidenceContext(quote, quote)).toBeNull();
    expect(evidenceContext(source + "\n" + quote, quote)).toEqual({ kind: "multiple" });
    expect(evidenceContext(undefined, quote)).toEqual({ kind: "unavailable" });
    expect(evidenceContext("Membership **starts** with a trial.", quote)).toEqual({ kind: "formatting" });
    expect(evidenceContext("Membership starts tomorrow.", quote)).toEqual({ kind: "missing" });
    expect(evidenceContext("Trial lasts 15 days.", "5 days")).toEqual({ kind: "missing" });
    expect(evidenceContext("```\n" + quote + " Example\n```", quote)).toBeNull();
  });

  it("bounds even very long surrounding lines", () => {
    const result = evidenceContext("word ".repeat(30000) + "Free passes here." + " tag".repeat(30000), "Free passes here.");
    expect(result?.kind).toBe("passage");
    if (result?.kind !== "passage") throw new Error();
    expect(result.before.length).toBeLessThanOrEqual(261);
    expect(result.after.length).toBeLessThanOrEqual(261);
    expect(result.before.startsWith("…") && result.after.endsWith("…")).toBe(true);
  });

  const quote = "| Audio exports |  | ✓ |";
  const header = "| Feature | [First](https://example.org/first) | Second |\n|:---|:---:|---:|";
  it("pairs the saved row with the correct headings without shifting blank cells", () => {
    const page = header + "\n| Capacity | 10 | 20 |\n" + quote;
    expect(evidenceContext(page, quote)).toEqual({ kind: "table", columns: [
      { header: "Feature", value: "Audio exports" },
      { header: "First", value: "" },
      { header: "Second", value: "✓" },
    ] });
    expect(evidenceContext(page, "Audio exports")).toEqual(evidenceContext(page, quote));
  });

  it("allows single-cell category dividers and still matches the original header", () => {
    const table = [header, "| Usage |", "| Albums | 5 | 20 |", "| Storage |", quote].join("\n");
    expect(evidenceContext(table, quote)).toEqual(evidenceContext(header + "\n" + quote, quote));
    for (const separator of ["| --- |", "| |", "| Damaged | row |", "A paragraph", "| Orphan"]) {
      const ambiguous = [header, separator, quote].join("\n");
      expect(evidenceContext(ambiguous, quote)).toEqual({ kind: "ambiguous_table" });
    }
  });

  it("supports escaped pipes and rejects ambiguous or detached rows", () => {
    const row = "| Work \\| storage | No | Yes |";
    expect(evidenceContext(header + "\n" + row, row)).toMatchObject({
      kind: "table", columns: [{ value: "Work | storage" }, { value: "No" }, { value: "Yes" }],
    });
    for (const page of [header + "\n\n" + quote, header + "\n| extra | value |\n" + quote,
      "| Row | Pro | Pro |\n|---|---|---|\n" + quote, quote]) {
      expect(evidenceContext(page, quote)).toEqual({ kind: "ambiguous_table" });
    }
  });
});
