import { describe, expect, it } from "vitest";
import { crawlDelayMs, isAllowed, parseRobots, selectGroup } from "./robots.js";

const UA = "MaintouchRefreshAgent/0.1 (content-refresh eval; respectful crawler)";

describe("robots.txt", () => {
  it("parses the real maintouch.com robots.txt", () => {
    const robots = parseRobots("User-agent: *\nAllow: /\nDisallow: /proposals/\n\nSitemap: https://maintouch.com/sitemap.xml\n");
    expect(robots.sitemaps).toEqual(["https://maintouch.com/sitemap.xml"]);
    expect(isAllowed(robots, UA, "/blogs/geo-vs-seo")).toBe(true);
    expect(isAllowed(robots, UA, "/")).toBe(true);
    expect(isAllowed(robots, UA, "/proposals/acme")).toBe(false);
    expect(isAllowed(robots, UA, "/proposals")).toBe(true); // "/proposals/" prefix only
  });

  it("uses the group naming our product token and the longest matching rule", () => {
    const robots = parseRobots(
      [
        "# comment",
        "User-agent: *",
        "Disallow: /",
        "",
        "User-agent: maintouchrefreshagent",
        "User-agent: otherbot",
        "Disallow: /private",
        "Allow: /private/public",
        "Crawl-delay: 2",
      ].join("\n"),
    );
    expect(selectGroup(robots, UA)?.agents).toEqual(["maintouchrefreshagent", "otherbot"]);
    expect(isAllowed(robots, UA, "/blogs/x")).toBe(true);
    expect(isAllowed(robots, UA, "/private/x")).toBe(false);
    expect(isAllowed(robots, UA, "/private/public/x")).toBe(true);
    expect(crawlDelayMs(robots, UA)).toBe(2000);
    expect(isAllowed(robots, "SomeOtherBot/1.0", "/blogs/x")).toBe(false);
  });

  it("supports * wildcards, $ anchors, empty Disallow and Allow-wins ties", () => {
    const robots = parseRobots(
      "User-agent: *\nDisallow: /*.pdf$\nDisallow: /search*q=\nDisallow:\nAllow: /tie\nDisallow: /tie\n",
    );
    expect(isAllowed(robots, UA, "/files/report.pdf")).toBe(false);
    expect(isAllowed(robots, UA, "/files/report.pdf?x=1")).toBe(true);
    expect(isAllowed(robots, UA, "/search?q=seo")).toBe(false);
    expect(isAllowed(robots, UA, "/tie")).toBe(true);
    expect(isAllowed(parseRobots(""), UA, "/anything")).toBe(true);
  });
});

it("merges named groups, preserves encoded separators and matches anchored literal segments", () => {
  const robots = parseRobots([
    "User-agent: MaintouchRefreshAgent", "Disallow: /%70rivate", "Crawl-delay: 1",
    "User-agent: MaintouchRefreshAgent", "Disallow: /a%2Fb", "Disallow: /docs/*/part$",
    "Disallow: /caf\u00e9", "Crawl-delay: 3",
  ].join("\n"));
  expect(isAllowed(robots, UA, "/private/one")).toBe(false);
  expect(isAllowed(robots, UA, "/a/b")).toBe(true);
  expect(isAllowed(robots, UA, "/a%2fb")).toBe(false);
  expect(isAllowed(robots, UA, "/docs/lesson/part")).toBe(false);
  expect(isAllowed(robots, UA, "/docs/lesson/part-two")).toBe(true);
  expect(isAllowed(robots, UA, "/caf%C3%A9")).toBe(false);
  expect(crawlDelayMs(robots, UA)).toBe(3000);
});
