import { describe, expect, it } from "vitest";
import type { PageSection, RefreshHunk } from "./schemas.js";
import { applyHunks, diffStats, findSlice, locateHunks, renderSectionsMarkdown, revisionHash, unifiedDiff } from "./hunks.js";

const H1 = "What is an SEO funnel? A complete guide for B2B SaaS";

function sections(): PageSection[] {
  return [
    {
      heading: "",
      anchor: "__intro",
      level: 1,
      order: 0,
      markdown:
        "An SEO funnel maps the content you publish to the stages buyers move through, from first search to signed contract. In 2026, AI answer engines sit at the top of that funnel too.\n\nIf you are new to AEO, start with our [AEO guide](https://maintouch.com/blogs/what-is-answer-engine-optimization-complete-guide).",
    },
    {
      heading: "What is an SEO funnel?",
      anchor: "what-is-an-seo-funnel",
      level: 2,
      order: 1,
      markdown:
        "An SEO funnel is a framework for organizing content by search intent. Top-of-funnel pages answer broad questions, and bottom-of-funnel pages convert.\n\n- **TOFU:** informational queries like \"what is AEO\"\n- **MOFU:** comparison queries such as \"AEO vs SEO\"\n- **BOFU:** high-intent queries like \"best AI SEO agent\"\n\nRead more in [mapping keywords to the buyer journey](/blogs/mapping-keywords-to-every-stage-of-the-buyer-journey).",
    },
    {
      heading: "Funnel stages compared",
      anchor: "funnel-stages-compared",
      level: 2,
      order: 2,
      markdown:
        "| Stage | Intent | Example content |\n| --- | --- | --- |\n| TOFU | Informational | Glossary posts |\n| MOFU | Commercial | Comparison guides |\n| BOFU | Transactional | Case studies |",
    },
    {
      heading: "Measuring funnel performance",
      anchor: "measuring-funnel-performance",
      level: 3,
      order: 3,
      markdown:
        "Track organic sessions, assisted conversions and AI-referred visits. Our guide to [tracking AI-referred traffic in GA4](https://maintouch.com/blogs/how-to-track-ai-referred-traffic-in-ga4) walks through the setup.\n\nMost teams review these numbers monthly.",
    },
  ];
}

function hunk(partial: Partial<RefreshHunk> & Pick<RefreshHunk, "anchor" | "originalText" | "proposedText">): RefreshHunk {
  return {
    sectionHeading: "",
    changeType: "tighten_structure",
    rationale: "test",
    evidenceSignals: [],
    citedUrls: [],
    riskLevel: "low",
    ...partial,
  };
}

describe("findSlice", () => {
  it("prefers exact matches and reports exact offsets", () => {
    const hay = "Alpha beta.\n\nGamma delta.";
    expect(findSlice(hay, "Gamma delta.")).toEqual({ kind: "found", start: 13, end: 25, mode: "exact" });
  });

  it("maps whitespace-tolerant matches back to original offsets", () => {
    const hay = "Intro.\n\nTrack organic sessions,\nassisted   conversions and visits.\n\nOutro.";
    const r = findSlice(hay, "Track organic sessions, assisted conversions and visits.");
    expect(r.kind).toBe("found");
    if (r.kind !== "found") return;
    expect(r.mode).toBe("whitespace");
    expect(hay.slice(r.start, r.end)).toBe("Track organic sessions,\nassisted   conversions and visits.");
  });

  it("loose tier tolerates curly quotes, dashes and markdown escapes", () => {
    const hay = "1\\. Pick a \\*primary\\* keyword — “AEO” first.";
    const r = findSlice(hay, '1. Pick a *primary* keyword - "AEO" first.');
    expect(r.kind).toBe("found");
    if (r.kind !== "found") return;
    expect(r.mode).toBe("loose");
    expect(hay.slice(r.start, r.end)).toBe(hay);
  });

  it("reports ambiguity instead of guessing", () => {
    expect(findSlice("Most teams review. Most teams review.", "Most teams review.")).toEqual({
      kind: "ambiguous",
      count: 2,
      mode: "exact",
    });
    expect(findSlice("a  b and a\nb", "a b")).toMatchObject({ kind: "ambiguous", mode: "whitespace" });
  });
});

describe("locateHunks", () => {
  it("locates exact and whitespace-tolerant hunks in the right section", () => {
    const secs = sections();
    const { locations, errors } = locateHunks(secs, [
      hunk({
        anchor: "measuring-funnel-performance",
        originalText: "Most teams review these numbers monthly.",
        proposedText: "Most teams review these numbers monthly and AI citations weekly.",
      }),
      hunk({
        anchor: "what-is-an-seo-funnel",
        originalText: "An SEO funnel is a framework for organizing content by search intent.   Top-of-funnel pages\nanswer broad questions",
        proposedText: "An SEO funnel organizes content by search intent. Top-of-funnel pages answer broad questions",
      }),
    ]);
    expect(errors).toEqual([]);
    expect(locations).toHaveLength(2);
    const [a, b] = locations;
    expect(a).toMatchObject({ hunkIndex: 0, sectionIndex: 3, matchMode: "exact" });
    expect(secs[3]!.markdown.slice(a!.start, a!.end)).toBe("Most teams review these numbers monthly.");
    expect(b).toMatchObject({ hunkIndex: 1, sectionIndex: 1, matchMode: "whitespace", start: 0 });
    expect(secs[1]!.markdown.slice(b!.start, b!.end)).toBe(
      "An SEO funnel is a framework for organizing content by search intent. Top-of-funnel pages answer broad questions",
    );
  });

  it("reports empty originals, unknown anchors, missing and ambiguous text", () => {
    const secs = sections();
    secs[2]!.markdown += "\n\nCase studies convert. Case studies convert.";
    const { locations, errors } = locateHunks(secs, [
      hunk({ anchor: "what-is-an-seo-funnel", originalText: "  \n", proposedText: "New FAQ answer." }),
      hunk({ anchor: "pricing-table", originalText: "Starter", proposedText: "Pro" }),
      hunk({ anchor: "__intro", originalText: "AI answer engines dominate search.", proposedText: "x" }),
      hunk({ anchor: "funnel-stages-compared", originalText: "Case studies convert.", proposedText: "x" }),
      // text exists, but in a different section than the anchor claims
      hunk({ anchor: "__intro", originalText: "Most teams review these numbers monthly.", proposedText: "x" }),
    ]);
    expect(locations).toEqual([]);
    expect(errors.map((e) => [e.hunkIndex, e.reason])).toEqual([
      [0, "empty_original"],
      [1, "anchor_not_found"],
      [2, "original_not_found"],
      [3, "original_ambiguous"],
      [4, "original_not_found"],
    ]);
    expect(errors[1]!.detail).toContain('"pricing-table"');
    expect(errors[3]!.detail).toContain("2×");
  });

  it("flags overlapping hunks in the same section (first one wins); touching ranges are fine", () => {
    const secs = sections();
    const { locations, errors } = locateHunks(secs, [
      hunk({ anchor: "__intro", originalText: "In 2026, AI answer engines sit at the top of that funnel too.", proposedText: "A" }),
      hunk({ anchor: "__intro", originalText: "AI answer engines sit at the top", proposedText: "B" }),
      hunk({ anchor: "__intro", originalText: "from first search to signed contract. ", proposedText: "C" }),
    ]);
    expect(locations.map((l) => l.hunkIndex)).toEqual([0, 2]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ hunkIndex: 1, reason: "overlap" });
    expect(errors[0]!.detail).toContain("hunk 0");
  });
});

describe("applyHunks", () => {
  it("applies insertions (paragraph + new content) and edits, right-to-left within a section", () => {
    const secs = sections();
    const original = secs.map((s) => s.markdown);
    const hunks = [
      hunk({
        anchor: "what-is-an-seo-funnel",
        changeType: "add_aeo_answer",
        originalText:
          "An SEO funnel is a framework for organizing content by search intent. Top-of-funnel pages answer broad questions, and bottom-of-funnel pages convert.",
        proposedText:
          "**Short answer:** an SEO funnel groups your pages by search intent so each buyer stage has content.\n\nAn SEO funnel is a framework for organizing content by search intent. Top-of-funnel pages answer broad questions, and bottom-of-funnel pages convert.",
      }),
      hunk({
        anchor: "what-is-an-seo-funnel",
        changeType: "add_internal_link",
        originalText: "- **MOFU:** comparison queries such as \"AEO vs SEO\"",
        proposedText: "- **MOFU:** comparison queries such as \"[AEO vs SEO](/blogs/aeo-vs-seo)\"",
      }),
      hunk({ anchor: "__intro", originalText: "In 2026,", proposedText: "As of 2026," }),
    ];
    const { sections: out, applied, errors } = applyHunks(secs, hunks);
    expect(errors).toEqual([]);
    expect(applied).toEqual([0, 1, 2]);
    expect(out[1]!.markdown.startsWith("**Short answer:** an SEO funnel groups")).toBe(true);
    expect(out[1]!.markdown).toContain('[AEO vs SEO](/blogs/aeo-vs-seo)"');
    expect(out[1]!.markdown).toContain("[mapping keywords to the buyer journey]");
    expect(out[0]!.markdown).toContain("As of 2026, AI answer engines");
    // untouched sections are untouched, and inputs are not mutated
    expect(out[2]).toBe(secs[2]);
    expect(out[3]).toBe(secs[3]);
    expect(secs.map((s) => s.markdown)).toEqual(original);
  });

  it("skips failing hunks but still applies the rest", () => {
    const { sections: out, applied, errors } = applyHunks(sections(), [
      hunk({ anchor: "nope", originalText: "x", proposedText: "y" }),
      hunk({ anchor: "measuring-funnel-performance", originalText: "monthly.", proposedText: "weekly." }),
    ]);
    expect(applied).toEqual([1]);
    expect(errors.map((e) => e.reason)).toEqual(["anchor_not_found"]);
    expect(out[3]!.markdown.endsWith("these numbers weekly.")).toBe(true);
  });

  it("replaces the exact original span for whitespace-tolerant matches", () => {
    const secs = sections();
    secs[3]!.markdown = "Track organic sessions,\nassisted conversions.\n\nMost teams review these numbers monthly.";
    const { sections: out } = applyHunks(secs, [
      hunk({
        anchor: "measuring-funnel-performance",
        originalText: "Track organic sessions, assisted conversions.",
        proposedText: "Track organic sessions, assisted conversions and AI citations.",
      }),
    ]);
    expect(out[3]!.markdown).toBe(
      "Track organic sessions, assisted conversions and AI citations.\n\nMost teams review these numbers monthly.",
    );
  });
});

describe("renderSectionsMarkdown", () => {
  it("reproduces the crawler page.markdown layout", () => {
    const md = renderSectionsMarkdown(H1, sections());
    expect(md).toBe(
      [
        `# ${H1}`,
        sections()[0]!.markdown,
        "## What is an SEO funnel?",
        sections()[1]!.markdown,
        "## Funnel stages compared",
        sections()[2]!.markdown,
        "### Measuring funnel performance",
        sections()[3]!.markdown,
      ].join("\n\n"),
    );
  });

  it("orders by `order`, skips empty intro/bodies, trims stray blank lines", () => {
    const secs: PageSection[] = [
      { heading: "Second", anchor: "second", level: 2, order: 2, markdown: "\n\nBody two.\n\n" },
      { heading: "", anchor: "__intro", level: 1, order: 0, markdown: "   " },
      { heading: "First", anchor: "first", level: 2, order: 1, markdown: "" },
    ];
    expect(renderSectionsMarkdown("Title", secs)).toBe("# Title\n\n## First\n\n## Second\n\nBody two.");
  });

  it("round-trips with applyHunks", () => {
    const { sections: out } = applyHunks(sections(), [
      hunk({ anchor: "__intro", originalText: "In 2026,", proposedText: "In late 2026," }),
    ]);
    const before = renderSectionsMarkdown(H1, sections());
    const after = renderSectionsMarkdown(H1, out);
    expect(after).toBe(before.replace("In 2026,", "In late 2026,"));
  });
});

describe("diffStats", () => {
  const para = (i: number) =>
    `Paragraph ${i}: answer engines such as ChatGPT and Perplexity increasingly summarize vendor pages, so each section needs a crisp, citable definition plus supporting detail for buyers comparing tools.`;
  const longPage = (): PageSection[] =>
    Array.from({ length: 8 }, (_, s) => ({
      heading: `Section ${s}`,
      anchor: `section-${s}`,
      level: 2,
      order: s,
      markdown: Array.from({ length: 6 }, (_, p) => para(s * 10 + p)).join("\n\n"),
    }));

  it("defines ratio = Σ max(original, proposed) / bodyChars over located hunks", () => {
    const secs = sections();
    const hunks = [
      hunk({ anchor: "__intro", originalText: "In 2026,", proposedText: "As of 2026," }), // +3
      hunk({ anchor: "measuring-funnel-performance", originalText: "Most teams review these numbers monthly.", proposedText: "Review monthly." }),
      hunk({ anchor: "missing", originalText: "ignored", proposedText: "ignored entirely" }),
    ];
    const stats = diffStats(secs, hunks);
    const body = secs.reduce((n, s) => n + s.markdown.length, 0);
    expect(stats.bodyChars).toBe(body);
    expect(stats.replacedChars).toBe("In 2026,".length + "Most teams review these numbers monthly.".length);
    expect(stats.insertedChars).toBe(3);
    expect(stats.ratio).toBeCloseTo((stats.replacedChars + stats.insertedChars) / body, 10);
  });

  it("a 2-paragraph edit on a long page stays well under the 0.45 budget", () => {
    const secs = longPage();
    const stats = diffStats(secs, [
      hunk({ anchor: "section-2", originalText: para(21), proposedText: `${para(21)} Updated with 2026 data.` }),
      hunk({ anchor: "section-5", originalText: para(53), proposedText: para(53).replace("crisp", "short") }),
    ]);
    expect(stats.ratio).toBeGreaterThan(0);
    expect(stats.ratio).toBeLessThan(0.1);
  });

  it("a full-page rewrite is ≈ 1.0 and exceeds 0.45", () => {
    const secs = longPage();
    const rewrite = secs.map((s) =>
      hunk({ anchor: s.anchor, originalText: s.markdown, proposedText: s.markdown.toUpperCase() }),
    );
    const stats = diffStats(secs, rewrite);
    expect(stats.ratio).toBeGreaterThan(0.45);
    expect(stats.ratio).toBeCloseTo(1, 5);
  });

  it("is 0 for no hunks and finite for an empty page", () => {
    expect(diffStats(sections(), []).ratio).toBe(0);
    const empty: PageSection[] = [{ heading: "", anchor: "__intro", level: 1, order: 0, markdown: "" }];
    expect(Number.isFinite(diffStats(empty, [hunk({ anchor: "__intro", originalText: "x", proposedText: "y" })]).ratio)).toBe(true);
  });
});

describe("revisionHash", () => {
  const a = hunk({ anchor: "__intro", originalText: "In 2026,", proposedText: "As of 2026," });
  const b = hunk({ anchor: "measuring-funnel-performance", originalText: "monthly.", proposedText: "weekly." });

  it("is a stable 64-char hex digest, independent of hunk order and metadata", () => {
    const h = revisionHash([a, b]);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(revisionHash([b, a])).toBe(h);
    const sameEditOtherMetadata: RefreshHunk = { ...a, rationale: "different", riskLevel: "high" };
    expect(revisionHash([sameEditOtherMetadata, b])).toBe(h);
  });

  it("changes when any edited text changes", () => {
    const h = revisionHash([a, b]);
    expect(revisionHash([{ ...a, proposedText: "As of late 2026," }, b])).not.toBe(h);
    expect(revisionHash([a])).not.toBe(h);
  });
});

describe("unifiedDiff", () => {
  it("returns empty string for identical inputs", () => {
    expect(unifiedDiff("same\ntext", "same\ntext")).toBe("");
  });

  it("produces a standard unified diff with 3 lines of context", () => {
    // 7 unchanged lines (e..k) between the changes > 2×context, so two hunks; 6 would merge (GNU semantics).
    const before = ["# Title", "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"].join("\n");
    const after = ["# Title", "a", "b", "c", "D!", "e", "f", "g", "h", "i", "j", "k", "l"].join("\n");
    expect(unifiedDiff(before, after, "blogs/seo-funnel.md")).toBe(
      [
        "--- a/blogs/seo-funnel.md",
        "+++ b/blogs/seo-funnel.md",
        "@@ -2,7 +2,7 @@",
        " a",
        " b",
        " c",
        "-d",
        "+D!",
        " e",
        " f",
        " g",
        "@@ -10,3 +10,4 @@",
        " i",
        " j",
        " k",
        "+l",
        "",
      ].join("\n"),
    );
  });

  it("merges nearby changes into one hunk and handles pure insert into empty", () => {
    const d = unifiedDiff("1\n2\n3\n4\n5", "1\nX\n3\nY\n5");
    expect(d.match(/^@@/gm)).toHaveLength(1);
    expect(d).toContain("@@ -1,5 +1,5 @@");
    expect(unifiedDiff("", "new line")).toBe("--- before\n+++ after\n@@ -0,0 +1,1 @@\n+new line\n");
  });

  it("renders a hunk-applied page diff", () => {
    const before = renderSectionsMarkdown(H1, sections());
    const { sections: out } = applyHunks(sections(), [
      hunk({ anchor: "measuring-funnel-performance", originalText: "monthly.", proposedText: "weekly." }),
    ]);
    const diff = unifiedDiff(before, renderSectionsMarkdown(H1, out));
    expect(diff).toContain("-Most teams review these numbers monthly.");
    expect(diff).toContain("+Most teams review these numbers weekly.");
  });
});
