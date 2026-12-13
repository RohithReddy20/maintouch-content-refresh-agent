import { describe, expect, it } from "vitest";
import {
  domainOf,
  extractBareDomains,
  extractUrls,
  mergeCompetitors,
  normalizeDomain,
  observeAnswer,
  type BrandIdentity,
} from "./observe.js";

const brand: BrandIdentity = { name: "Maintouch", domain: "maintouch.com" };

describe("observeAnswer — brand mentions", () => {
  it("detects word-boundary, case-insensitive mentions and merges name-inside-domain overlaps", () => {
    const answer = "Maintouch (maintouch.com) automates AEO. MAINTOUCH's agents also refresh pages.";
    const obs = observeAnswer(answer, brand);
    expect(obs.brandMentioned).toBe(true);
    // "Maintouch", "maintouch.com" (counted once, not as name + domain), "MAINTOUCH's"
    expect(obs.mentionCount).toBe(3);
    expect(obs.firstMentionOffset).toBe(0);
  });

  it("does not match the brand inside a longer word", () => {
    const obs = observeAnswer("Maintouchable surfaces and premaintouch steps are unrelated.", brand);
    expect(obs.brandMentioned).toBe(false);
    expect(obs.mentionCount).toBe(0);
    expect(obs.firstMentionOffset).toBeNull();
  });

  it("reports the offset of the first mention", () => {
    const answer = "Top picks: Profound, Peec AI, and Maintouch.";
    const obs = observeAnswer(answer, brand);
    expect(obs.firstMentionOffset).toBe(answer.indexOf("Maintouch"));
    expect(obs.mentionCount).toBe(1);
  });

  it("counts a domain-only reference as a mention", () => {
    const obs = observeAnswer("Docs live at https://www.maintouch.com/platform/aeo.", brand);
    expect(obs.brandMentioned).toBe(true);
    expect(obs.mentionCount).toBe(1);
  });

  it("supports aliases and multi-word names with flexible whitespace", () => {
    const obs = observeAnswer("Try Main  Touch for this.", { name: "Main Touch", domain: "maintouch.com", aliases: ["MT Agent"] });
    expect(obs.mentionCount).toBe(1);
    const obs2 = observeAnswer("The MT Agent handles refreshes.", { name: "Main Touch", domain: "maintouch.com", aliases: ["MT Agent"] });
    expect(obs2.brandMentioned).toBe(true);
  });
});

describe("observeAnswer — URLs, domains, citations", () => {
  it("extracts markdown links and trims trailing punctuation", () => {
    const answer = [
      "1. **[Maintouch](https://www.maintouch.com/platform/aeo-agent)** — agentic AEO.",
      "2. Profound: https://www.tryprofound.com/pricing.",
      "3. See <https://ahrefs.com/blog/ai-overviews/>, or **https://peec.ai**!",
      '4. [Semrush](https://www.semrush.com/kb/ "Semrush KB"); also (https://otterly.ai/).',
    ].join("\n");
    const obs = observeAnswer(answer, brand);
    expect(obs.citedUrls).toEqual([
      "https://www.maintouch.com/platform/aeo-agent",
      "https://www.tryprofound.com/pricing",
      "https://ahrefs.com/blog/ai-overviews/",
      "https://peec.ai",
      "https://www.semrush.com/kb/",
      "https://otterly.ai/",
    ]);
    expect(obs.citedDomains).toEqual(["maintouch.com", "tryprofound.com", "ahrefs.com", "peec.ai", "semrush.com", "otterly.ai"]);
    expect(obs.brandCited).toBe(true);
  });

  it("keeps balanced parentheses inside URLs but drops an unbalanced closing one", () => {
    expect(extractUrls("(see https://en.wikipedia.org/wiki/Search_engine_(computing))")).toEqual([
      "https://en.wikipedia.org/wiki/Search_engine_(computing)",
    ]);
    expect(extractUrls("(https://example.com/a)")).toEqual(["https://example.com/a"]);
  });

  it("de-duplicates repeated URLs and domains", () => {
    const obs = observeAnswer("https://ahrefs.com/a https://ahrefs.com/a https://www.ahrefs.com/b", brand);
    expect(obs.citedUrls).toEqual(["https://ahrefs.com/a", "https://www.ahrefs.com/b"]);
    expect(obs.citedDomains).toEqual(["ahrefs.com"]);
  });

  it("counts bare domains on an allow-listed TLD but not file names, frameworks or e-mails", () => {
    const text = "Use Otterly (otterly.ai) or Scrunch at scrunchai.com. Built with Node.js and Next.js; export report.pdf; mail hi@maintouch.com.";
    expect(extractBareDomains(text)).toEqual(["otterly.ai", "scrunchai.com"]);
    const obs = observeAnswer(text, brand);
    expect(obs.brandCited).toBe(false); // e-mail is a mention, not a citation
    expect(obs.brandMentioned).toBe(true);
  });

  it("brandCited is false when the brand is mentioned but never linked", () => {
    const obs = observeAnswer("Maintouch is an option; see https://www.tryprofound.com for Profound.", brand);
    expect(obs.brandMentioned).toBe(true);
    expect(obs.brandCited).toBe(false);
  });

  it("treats brand subdomains as brand citations", () => {
    expect(observeAnswer("https://docs.maintouch.com/start", brand).brandCited).toBe(true);
  });

  it("recognizes the actual site domain across TLDs and Unicode spellings", () => {
    const museum = { name: "City Museum", domain: "xn--mnchen-3ya.museum" };
    expect(observeAnswer("See archiv.münchen.museum for the exhibit.", museum)).toMatchObject({
      brandMentioned: true, brandCited: true, citedDomains: ["archiv.xn--mnchen-3ya.museum"],
    });
    expect(observeAnswer("Email info@münchen.museum or open scan.pdf", museum).brandCited).toBe(false);
    expect(observeAnswer("See münchen.museum.example for the exhibit.", museum).brandCited).toBe(false);
  });

  it("normalizes domains", () => {
    expect(normalizeDomain("https://WWW.Maintouch.com/blogs?x=1")).toBe("maintouch.com");
    expect(domainOf("https://www.tryprofound.com:443/x")).toBe("tryprofound.com");
    expect(domainOf("mailto:a@b.com")).toBeNull();
  });
});

describe("observeAnswer — competitors", () => {
  it("finds known competitors in order of appearance, excluding the brand", () => {
    const answer = "Shortlist: AirOps for workflows, Peec AI for tracking, then Profound. Maintouch also fits.";
    const obs = observeAnswer(answer, brand, ["Profound", "Peec AI", "AirOps", "Maintouch", "Scrunch"]);
    expect(obs.competitorsMentioned).toEqual(["AirOps", "Peec AI", "Profound"]);
  });

  it("does not match competitor names inside other words", () => {
    expect(observeAnswer("Profoundly useful.", brand, ["Profound"]).competitorsMentioned).toEqual([]);
  });

  it("mergeCompetitors unions case-insensitively and drops brand variants", () => {
    expect(mergeCompetitors(brand, ["Profound", "Peec AI"], ["profound", "Otterly.AI", "Maintouch", "maintouch.com", "Ahrefs"])).toEqual([
      "Profound",
      "Peec AI",
      "Otterly.AI",
      "Ahrefs",
    ]);
  });
});
