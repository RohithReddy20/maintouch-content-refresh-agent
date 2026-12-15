import { describe, expect, it } from "vitest";
import { renderSectionsMarkdown, sha256Hex } from "@maintouch/shared";
import { ParsedPageSchema } from "@maintouch/shared/schemas";
import { countWords, decodeCfEmail, parsePage, renderPageMarkdown, slugify } from "./parse.js";

const SITE = "https://maintouch.com";

describe("deployment-only image changes", () => {
  const image = "/_next/image?url=%2Fphotos%2Foaks-1.webp&w=1200&q=75";
  const stamp = "&dpl=dpl_0123456789abcdefghijkLMNOPQR";
  const parse = (src: string, alt = "Oaks", head = "") =>
    parsePage(`<head>${head}</head><main><p><img alt="${alt}" src="${src}"></p></main>`, SITE + "/blog/trees", SITE);

  it("ignores only the terminal deployment token in a local optimized image", () => {
    const page = parse(image + stamp);
    expect(page.markdown).toBe(`![Oaks](${image})`);
    expect(page.contentHash).toBe(parse(image + stamp.replace("abc", "xyz")).contentHash);
    expect(page.contentHash).toBe(parse(image).contentHash);
    expect(page.contentHash).not.toBe(parse(image + stamp, "Maples").contentHash);
    for (const src of [image.replace("oaks", "maples"), image.replace("1200", "800"), image.replace("75", "90")]) {
      expect(parse(src + stamp).contentHash).not.toBe(page.contentHash);
    }
  });

  it("retains links, nonlocal images, custom tokens, other parameters and different bases", () => {
    for (const src of [
      "https://cdn.example.org" + image + stamp, image.replace("_next", "custom") + stamp,
      image.replace("%2Fphotos", "https%3A%2F%2Fcdn.example.org") + stamp,
      image.replace("%2Fphotos", "%2F%2Fcdn.example.org") + stamp, image + "&dpl=company",
      image + stamp + "&v=3", image + "&v=3" + stamp,
    ]) expect(parse(src).markdown).toContain(src);
    expect(parse(image + stamp, "Trees", '<base href="https://cdn.example.org/">').markdown).toContain(stamp);
    expect(parsePage(`<main><a href="${image + stamp}">Open</a></main>`, SITE, SITE).markdown).toContain(stamp);
  });
});

describe("same-page jump links", () => {
  const parse = (body: string, head = "") =>
    parsePage(`<head>${head}</head><body><main><article><h1>Book</h1>${body}</article></main></body>`, SITE + "/blog/book", SITE);
  const checks = (body: string, head?: string) => parse(body, head).sections.flatMap(s => s.jumpLinks ?? []);

  it("matches actual heading targets, including offset spans, without changing stored section keys or link counts", () => {
    const page = parse(`<p><a href="#part-one">Start here</a> and <a href="#part-one">again</a>.</p>
      <span id="part-one-setup:1"></span><h2>Setup</h2><p><a href="#next">Continue</a></p>
      <h3 id="next_step">Step two</h3><p>Done</p>`);
    expect(page.sections.map(s => s.anchor)).toEqual(["__intro", "setup", "next_step"]);
    expect(page.sections[0]?.jumpLinks).toEqual([{ label: "Start here", current: "#part-one", suggested: "#part-one-setup:1" }]);
    expect(page.sections[1]?.jumpLinks).toEqual([{ label: "Continue", current: "#next", suggested: "#next_step" }]);
    expect(page.internalLinks).toEqual([]);
    expect(page.markdown).toContain("[Start here](#part-one)");
    expect(page.contentHash).toBe(sha256Hex(page.markdown));
  });

  it("respects exact targets anywhere in the document, including removed widgets and named anchors", () => {
    for (const target of ['<aside id="topic"></aside>', '<a name="topic"></a>', '<div id="topic"></div>']) {
      expect(checks(`<p><a href="#topic">Read</a></p>${target}<h2 id="topic-summary">Notes</h2>`)).toEqual([]);
    }
  });

  it("skips ambiguous, duplicate, generated, unrelated and non-heading targets", () => {
    for (const target of [
      '<h2 id="topic-left">One</h2><h2 id="topic-right">Two</h2>',
      '<h2 id="topic-left">One</h2><div id="topic-left"></div>',
      '<h2 id="topicology">Notes</h2>', '<h2>Topic summary</h2>', '<p id="topic-summary">Notes</p>',
      '<h2 id="topic-related">Related posts</h2>',
    ]) expect(checks(`<p><a href="#topic">Read</a></p>${target}`)).toEqual([]);
    expect(checks('<a href="#radix-1">Read</a><h2 id="radix-1-abc">Notes</h2>')).toEqual([]);
  });

  it("ignores UI actions, fragment directives, other bases, code and discarded links", () => {
    const link = '<a href="#topic">Read</a>';
    const end = '<h2 id="topic-summary">Notes</h2>';
    expect(checks(link + end, '<base href="/other/">')).toEqual([]);
    for (const href of ["#", "#top", "#TOP", "#/topic", "#!topic", "#:~:text=topic", "#to%70ic", "/other#topic"]) {
      expect(checks(`<a href="${href}">Read</a><h2 id="${href.slice(1)}-intro">Notes</h2>`)).toEqual([]);
    }
    expect(checks(`<nav>${link}</nav><pre>${link}</pre><a href="#topic" role="button">Show</a>
      <a onclick="openPanel()" href="#topic">Show</a>${end}<h2>Related posts</h2>${link}`)).toEqual([]);
  });

  it("bounds results per page, even across multiple sections", () => {
    const body = Array.from({ length: 12 }, (_, i) =>
      `<h2 id="step${i}-next">Step ${i}</h2><a href="#step${i}">Details</a>`).join("");
    expect(checks(body)).toHaveLength(8);
  });
});

/** Mimics the real maintouch.com blog template (Svelte SSR comments, sticky header, article .prose, TOC aside, CTA, related posts, footer). */
const BLOG_HTML = `<!doctype html><html><head>
<meta charset="utf-8">
<title>GEO vs SEO: Why It Matters</title>
<meta name="description" content="Learn the real difference between GEO and SEO.">
<link rel="canonical" href="https://maintouch.com/blogs/geo-vs-seo/">
<meta property="article:published_time" content="2026-02-23">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"BlogPosting","datePublished":"2026-02-23","dateModified":"2026-12-01T10:00:55.233Z"}</script>
</head><body><div><div class="min-h-screen">
<div class="sticky top-0"><header><nav><a href="/platform">Platform</a><a href="/pricing">Pricing</a><a href="/demo">Book a demo</a></nav></header></div>
<main><article>
  <header class="px-5"><a href="/blogs">Blog</a><h1 class="font-display"><!--[-->GEO vs SEO: What's the Difference<!--]--></h1>
    <div><p>By Bennett Cohen</p><div>Published February 23, 2026</div></div>
    <div><a href="https://chatgpt.com/?q=x">Open in ChatGPT</a></div></header>
  <div class="grid">
    <div class="min-w-0">
      <div class="kanban-card"><div>Get Maintouch Turn search into growth.</div><a href="/demo">Book demo</a></div>
      <div class="kanban-card"><nav class="grid"><a href="#what-is-geo">What Is GEO?</a></nav></div>
      <div class="prose max-w-none">
        <p><!--[-->Everyone keeps asking me about SEO vs. GEO. See <a href="/blogs/best-geo-practices/?utm_source=x">best GEO practices</a>.<!--]--></p>
        <p><strong>TLDR:</strong></p>
        <ul><!--[--><li>GEO optimizes for AI citations.</li><li><a href="https://www.seerinteractive.com/insights/87-percent">87% of ChatGPT citations</a> come from Bing top results.</li><!--]--></ul>
        <h2 id="what-is-geo"><!--[-->What Is GEO?<!--]--></h2>
        <p>GEO is optimizing your content to get cited. Read <a href="https://www.maintouch.com/platform/ai-visibility/">AI Visibility</a> for more.</p>
        <div class="my-6 overflow-x-auto"><div><table><thead><tr><!--[--><th>Metric</th><th>SEO</th><th>GEO</th><!--]--></tr></thead>
          <tbody><!--[--><tr><!--[--><td>What You Track</td><td>Rankings | CTR</td><td>AI citations</td><!--]--></tr><!--]--></tbody></table></div></div>
        <h2 id="faq">FAQ</h2>
        <h3 id="how-long-does-it-take">How long does it take?</h3>
        <p>3 to 6 months minimum. <a href="/demo">Book a demo</a> to learn more about <em>AI-based</em> search.</p>
        <h3>Do I need both?</h3>
        <p>You do both at once.</p>
      </div>
      <section class="mt-10"><div>About the author Bennett Cohen</div></section>
      <div class="mt-10"><section><h2>Turn search into your best growth channel.</h2><a href="/demo">Book a demo</a></section></div>
      <section class="mt-10"><div>Related reading <a href="/blogs">All posts</a></div><div><a href="/blogs/other"><h3>Win Citations Today</h3></a></div></section>
    </div>
    <aside class="hidden"><nav><a href="#faq">FAQ</a></nav><div>Win on search. <a href="/demo">Book a demo</a></div></aside>
  </div>
</article></main>
<footer><div>Maintouch Where marketers build pipeline</div><a href="/privacy-policy">Privacy Policy</a><button>Cookie preferences</button></footer>
<div id="cookie-banner"><p>We use cookies</p></div>
</div></div></body></html>`;

describe("parsePage (blog)", () => {
  const page = parsePage(BLOG_HTML, "https://maintouch.com/blogs/geo-vs-seo", SITE);

  it("validates against ParsedPageSchema and extracts head metadata", () => {
    expect(() => ParsedPageSchema.parse(page)).not.toThrow();
    expect(page.title).toBe("GEO vs SEO: Why It Matters");
    expect(page.h1).toBe("GEO vs SEO: What's the Difference");
    expect(page.metaDescription).toBe("Learn the real difference between GEO and SEO.");
    expect(page.canonicalUrl).toBe("https://maintouch.com/blogs/geo-vs-seo");
    expect(page.publishedAt).toBe("2026-02-23T00:00:00.000Z");
    expect(page.modifiedAt).toBe("2026-12-01T10:00:55.233Z"); // from JSON-LD (no meta modified_time)
    expect(page.pageType).toBe("blog");
    expect(page.path).toBe("/blogs/geo-vs-seo");
    expect(page.locked).toBe(false);
    expect(page.lockedSections).toEqual([]);
  });

  it("splits sections at H2/H3 using heading ids, slugs when missing, __intro first", () => {
    expect(page.sections.map((s) => [s.anchor, s.level, s.heading])).toEqual([
      ["__intro", 1, ""],
      ["what-is-geo", 2, "What Is GEO?"],
      ["faq", 2, "FAQ"],
      ["how-long-does-it-take", 3, "How long does it take?"],
      ["do-i-need-both", 3, "Do I need both?"],
    ]);
    expect(page.sections.map((s) => s.order)).toEqual([0, 1, 2, 3, 4]);
    expect(page.sections[2]?.markdown).toBe("");
  });

  it("renders the canonical page markdown layout (= renderSectionsMarkdown) and hashes it", () => {
    expect(page.markdown.startsWith("# GEO vs SEO: What's the Difference\n\nEveryone keeps asking me")).toBe(true);
    expect(page.markdown).toContain("\n\n## What Is GEO?\n\nGEO is optimizing");
    expect(page.markdown).toContain("\n\n## FAQ\n\n### How long does it take?\n\n3 to 6 months minimum.");
    expect(page.markdown).toBe(renderPageMarkdown(page.h1, page.sections));
    expect(page.markdown).toBe(renderSectionsMarkdown(page.h1, page.sections));
    expect(page.contentHash).toBe(sha256Hex(page.markdown));
    expect(page.wordCount).toBe(countWords(page.markdown));
  });

  it("excludes nav/header/footer/TOC/CTA/related/cookie chrome", () => {
    for (const junk of [
      "Platform",
      "Open in ChatGPT",
      "By Bennett Cohen",
      "Get Maintouch",
      "About the author",
      "Turn search into your best growth channel",
      "Related reading",
      "Win Citations Today",
      "Where marketers build pipeline",
      "Cookie preferences",
      "We use cookies",
    ]) {
      expect(page.markdown).not.toContain(junk);
    }
  });

  it("keeps link text and hrefs verbatim in section markdown (no escaping)", () => {
    const intro = page.sections[0]!.markdown;
    expect(intro).toContain("[best GEO practices](/blogs/best-geo-practices/?utm_source=x)");
    expect(intro).toContain("- [87% of ChatGPT citations](https://www.seerinteractive.com/insights/87-percent) come from Bing top results.");
    expect(intro).toContain("**TLDR:**");
    expect(page.sections[3]!.markdown).toBe("3 to 6 months minimum. [Book a demo](/demo) to learn more about *AI-based* search.");
  });

  it("converts tables to GFM (svelte comments stripped, pipes escaped)", () => {
    const geo = page.sections[1]!.markdown;
    expect(geo).toContain("| Metric | SEO | GEO |\n| --- | --- | --- |\n| What You Track | Rankings \\| CTR | AI citations |");
  });

  it("records internal links as absolute normalized URLs (site host) with their section anchor; external links separately", () => {
    expect(page.sections[1]!.markdown).toContain("[AI Visibility](https://www.maintouch.com/platform/ai-visibility/)");
    expect(page.internalLinks).toEqual([
      { href: "https://maintouch.com/blogs/best-geo-practices", text: "best GEO practices", anchor: "__intro" },
      { href: "https://maintouch.com/platform/ai-visibility", text: "AI Visibility", anchor: "what-is-geo" },
      { href: "https://maintouch.com/demo", text: "Book a demo", anchor: "how-long-does-it-take" },
    ]);
    expect(page.externalLinks).toEqual(["https://www.seerinteractive.com/insights/87-percent"]);
  });
});

const PRODUCT_HTML = `<html><head><title>Pricing</title></head><body>
<header><nav><a href="/">Home</a></nav></header>
<main><section>
  <h1>Plans &amp; Pricing</h1>
  <div aria-hidden="true"><h3>Duplicate desktop card</h3></div>
  <div><h2>Analytics<br>&amp; Visibility</h2><p>$149 /month (starting)</p><a href="https://app.maintouch.com/sign-up">Start free trial</a></div>
  <section><h2>Compare plans</h2><table><tr><td>Plan</td><td>Price</td></tr><tr><td>Agents</td><td>$2,999/month</td></tr>
    <tr><td>SSO</td><td><svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"></path></svg></td></tr></table></section>
  <section><h2>Pricing questions</h2>
    <div data-accordion-item><div role="heading" aria-level="3" id="bits-s40"><button aria-expanded="false" id="bits-s41">Is there a free trial?</button></div>
    <div data-accordion-content hidden><p>Analytics &amp; Visibility comes with a 5-day free trial.</p></div></div>
  </section>
  <ol><li><h3>Step one</h3><p>Open Connectors.</p></li></ol>
  <div><a href="/resources/a"><div><h3 class="sr-only">Card title</h3><p>Card blurb</p></div></a></div>
  <div><h2>Stop content decay</h2><p>Refresh what matters.</p><form><input type="email"><button type="submit">Start now</button></form></div>
</section></main><footer>f</footer></body></html>`;

describe("parsePage (marketing page)", () => {
  const page = parsePage(PRODUCT_HTML, "https://maintouch.com/pricing", SITE);

  it("auto-locks the page and detects locked sections", () => {
    expect(page.pageType).toBe("pricing");
    expect(page.locked).toBe(true);
    expect(page.lockReason).toMatch(/pricing/);
    expect(page.lockedSections).toEqual(
      expect.arrayContaining(["analytics-visibility", "compare-plans", "stop-content-decay"]),
    );
  });

  it("handles <br> in headings, aria-hidden duplicates, accordions, icon cells, lists of headings, card links and CTA forms", () => {
    const anchors = page.sections.map((s) => s.anchor);
    expect(page.sections.find((s) => s.anchor === "analytics-visibility")?.heading).toBe("Analytics & Visibility");
    expect(page.markdown).not.toContain("Duplicate desktop card");
    expect(anchors).toContain("is-there-a-free-trial"); // generated ids (bits-*) are not used as anchors
    expect(page.sections.find((s) => s.anchor === "is-there-a-free-trial")?.markdown).toBe(
      "Analytics & Visibility comes with a 5-day free trial.",
    );
    expect(page.markdown).toContain("| SSO | ✓ |");
    expect(page.sections.find((s) => s.anchor === "step-one")?.markdown).toMatch(/^Open Connectors\./);
    expect(page.markdown).toContain("[Card title Card blurb](/resources/a)");
    expect(page.sections.find((s) => s.anchor === "stop-content-decay")?.markdown).toBe("Refresh what matters.\n\nStart now");
    expect(page.markdown).toBe(renderSectionsMarkdown(page.h1, page.sections));
  });
});

describe("helpers", () => {
  it("slugify matches the site's heading-id style", () => {
    expect(slugify("What's the main difference between SEO & GEO?")).toBe("what-s-the-main-difference-between-seo-geo");
    expect(slugify("  Café  déjà vu ")).toBe("cafe-deja-vu");
  });

  it("renderPageMarkdown skips the intro heading and empty bodies", () => {
    expect(
      renderPageMarkdown("Title", [
        { heading: "", level: 1, markdown: "Intro." },
        { heading: "A", level: 2, markdown: "" },
        { heading: "B", level: 3, markdown: "Body." },
      ]),
    ).toBe("# Title\n\nIntro.\n\n## A\n\n### B\n\nBody.");
  });
});

describe("Cloudflare email obfuscation", () => {
  const encode = (email: string, key: number) =>
    key.toString(16).padStart(2, "0") +
    [...new TextEncoder().encode(email)].map((b) => (b ^ key).toString(16).padStart(2, "0")).join("");
  const page = (key: number) => `<html><head><title>Contact</title></head><body><main><h1>Contact</h1>
    <p>Email <a href="/cdn-cgi/l/email-protection#${encode("hello@maintouch.com", key)}"><span class="__cf_email__" data-cfemail="${encode("hello@maintouch.com", key)}">[email&#160;protected]</span></a> any time.</p>
    <p>Billing: <span class="__cf_email__" data-cfemail="${encode("billing@maintouch.com", key)}">[email&#160;protected]</span></p>
  </main></body></html>`;

  it("decodes the address, so the content hash is stable across per-request keys and no /cdn-cgi link is recorded", () => {
    const a = parsePage(page(0x29), `${SITE}/contact`, SITE);
    const b = parsePage(page(0xd0), `${SITE}/contact`, SITE);
    expect(a.markdown).toContain("Email [hello@maintouch.com](mailto:hello@maintouch.com) any time.");
    expect(a.markdown).toContain("Billing: billing@maintouch.com");
    expect(a.markdown).not.toMatch(/email-protection|protected\]/);
    expect(a.contentHash).toBe(b.contentHash);
    expect(a.internalLinks).toEqual([]);
    expect(a.externalLinks).toEqual([]);
  });

  it("decodeCfEmail rejects malformed input", () => {
    expect(decodeCfEmail(encode("team@maintouch.com", 0x63))).toBe("team@maintouch.com");
    expect(decodeCfEmail("")).toBeNull();
    expect(decodeCfEmail("zz11")).toBeNull();
    expect(decodeCfEmail(encode("not-an-email", 0x10))).toBeNull();
  });
});

describe("article metadata", () => {
  const parse = (markup: string) => parsePage(
    `<html><body><main><article><h1>Growing mint</h1><div>${markup}</div><p>Water well.</p></article></main></body></html>`,
    SITE + "/blog/mint", SITE,
  ).markdown;
  const dot = '<span class="dot" aria-hidden="true"></span>';
  const date = '<time datetime="2026-05-03">May 3, 2026</time>';
  it("preserves word boundaries around a date with empty visual separators", () => {
    expect(parse(`<span>A. Walker</span>${dot}${date}${dot}<span>4 min read</span>`))
      .toContain("A. Walker May 3, 2026 4 min read");
  });
  it("keeps inline punctuation, adjacent words, linked text and code intact", () => {
    const body = `<span>Mid</span>${dot}<span>day</span> <em>today</em>! ${date}${dot}<span>, noon</span>. <a href="/a">Root</a>-bound. <code>v${dot}${date}</code>`;
    expect(parse(body)).toContain("Midday *today*! May 3, 2026, noon. [Root](/a)-bound. `vMay 3, 2026`");
  });
});

describe("arbitrary website routes", () => {
  const article = (head: string) => `<html><head>${head}</head><body><main><h1>Brewing coffee</h1><p>Read our <a href="filters">filter guide</a>.</p></main></body></html>`;

  it.each([
    '<meta property="og:type" content="article">',
    '<script type="application/ld+json">{"@graph":[{"@type":["BlogPosting"]}]}</script>',
    '<script type="application/ld+json">{"@type":"https://schema.org/Article"}</script>',
  ])("recognizes editorial metadata on an otherwise unknown URL", head => {
    expect(parsePage(article(head), SITE + "/how-to-brew", SITE).pageType).toBe("blog");
    expect(parsePage(article(head), SITE + "/pricing", SITE).pageType).toBe("pricing");
    expect(parsePage(article(head), SITE + "/terms", SITE).locked).toBe(true);
  });

  it("resolves links and canonical metadata against the returned document while retaining its requested identity", () => {
    const head = '<base href="../reference/"><link rel="canonical" href="coffee">';
    const page = parsePage(article(head), SITE + "/short", SITE, SITE + "/guides/brewing/");
    expect(page.url).toBe(SITE + "/short");
    expect(page.canonicalUrl).toBe(SITE + "/guides/reference/coffee");
    expect(page.internalLinks.map(l => l.href)).toContain(SITE + "/guides/reference/filters");
    const locked = parsePage(article(""), SITE + "/outdated", SITE, SITE + "/pricing/");
    expect(locked).toMatchObject({ path: "/outdated", pageType: "pricing", locked: true });
  });
});

describe("international editorial pages", () => {
  it("keeps the semantic article's headline, section text, and original marker-like content", () => {
    const html = '<title>Une histoire</title><h1>Magazine</h1><div>Subscribe to our magazine</div>' +
      '<article><h1>Les forêts</h1><p>Intro.</p><h2>Source</h2><p data-mtsec="81">Original MTSECMARK0X <a href="/auteur">crédit</a>.</p></article>';
    const page = parsePage(html, SITE + "/fr/blog/forets", SITE);
    expect(page.h1).toBe("Les forêts");
    expect(page.markdown).toContain("Original MTSECMARK0X");
    expect(page.markdown).not.toContain("Subscribe");
    expect(page.internalLinks).toEqual([expect.objectContaining({ anchor: "source", text: "crédit" })]);
    expect(parsePage(html, SITE + "/fr/blog/forets", SITE).contentHash).toBe(page.contentHash);
  });

  it("counts words in articles with unspaced scripts and preserves English hyphenated counts", () => {
    expect(countWords("日本の文化について紹介します。")).toBeGreaterThan(3);
    expect(countWords("การเรียนภาษาไทย")).toBeGreaterThan(1);
    expect(countWords("Learn [on-page SEO](/article).")).toBe(3);
  });

  it("retains the real port for links outside the crawl origin and preserves HTTPS after upgrades", () => {
    const html = '<p><a href="https://example.com:8443/docs">docs</a><a href="https://www.example.com/blog/new">new</a></p>';
    const page = parsePage(html, "http://example.com/post", "http://example.com", "https://www.example.com/post");
    expect(page.externalLinks).toContain("https://example.com:8443/docs");
    expect(page.internalLinks.map(l => l.href)).toContain("https://example.com/blog/new");
  });
});

it("uses a headline from this document and ignores article metadata belonging to a linked page", () => {
  const site = "https://example.com";
  const graph = (node: object) => '<script type="application/ld+json">' + JSON.stringify({ "@graph": [node] }) + "</script>";
  const other = { "@type": "NewsArticle", url: site + "/a-story", headline: "Another story", datePublished: "2025-03-04" };
  const listing = parsePage(graph(other) + '<meta property="og:title" content="Our stories"><p>Recent stories.</p>', site + "/latest", site);
  expect(listing).toMatchObject({ pageType: "other", title: "Our stories", publishedAt: null });
  const detail = parsePage(graph(other) + "<article><p>Story detail.</p></article>", site + "/a-story", site);
  expect(detail).toMatchObject({ pageType: "blog", title: "Another story", publishedAt: "2025-03-04T00:00:00.000Z" });
});
