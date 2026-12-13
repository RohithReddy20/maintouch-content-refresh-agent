import { afterEach, describe, expect, it, vi } from "vitest";
import { contentPathFor, replaceContentBody, stripFrontMatter } from "./document.js";
import { contentAuthor, gitEnv } from "./git.js";

afterEach(() => vi.unstubAllEnvs());

describe("content file paths", () => {
  it("preserves distinct international page names instead of collapsing them to index.md", () => {
    expect(contentPathFor("/docs/咖啡")).toBe("content/docs/咖啡.md");
    expect(contentPathFor("/docs/茶")).toBe("content/docs/茶.md");
    expect(contentPathFor("/caf%C3%A9")).toBe("content/café.md");
    expect(contentPathFor("/cafe\u0301")).toBe("content/café.md");
    expect(contentPathFor("/लेख/कॉफी")).toBe("content/लेख/कॉफी.md");
  });

  it("keeps existing ASCII paths and removes traversal segments", () => {
    expect(contentPathFor("/blogs/coffee-guide")).toBe("content/blogs/coffee-guide.md");
    expect(contentPathFor("/")).toBe("content/index.md");
    expect(contentPathFor("/docs/")).toBe("content/docs/index.md");
    expect(contentPathFor("/%2e%2e/%2e%2e/coffee")).toBe("content/coffee.md");
  });
});

describe("existing CMS documents", () => {
  it("preserves YAML metadata byte-for-byte and the file's CRLF convention", () => {
    const metadata = '---\r\nlayout: article\r\ntags: [coffee, guides]\r\ndate: 2026-01-02\r\ncustom: "  preserved  "\r\n---\r\n\r\n';
    const original = metadata + "# Coffee\r\n\r\nOld paragraph.\r\n";
    const next = replaceContentBody(original, "# Coffee\n\nUpdated paragraph.");
    expect(next).toBe(metadata + "# Coffee\r\n\r\nUpdated paragraph.\r\n");
    expect(stripFrontMatter(next)).toBe("# Coffee\r\n\r\nUpdated paragraph.");
  });

  it("preserves TOML and empty front matter, and accepts a closing delimiter at EOF", () => {
    expect(replaceContentBody('+++\ntitle = "Coffee"\n+++\n\nOld', "New")).toBe('+++\ntitle = "Coffee"\n+++\n\nNew');
    expect(replaceContentBody("---\n---\nOld", "New")).toBe("---\n---\nNew");
    expect(replaceContentBody("---\nlayout: page\n---", "New")).toBe("---\nlayout: page\n---\nNew");
  });

  it("does not add metadata to plain Markdown or mistake a later rule for a leading metadata block", () => {
    expect(replaceContentBody("# Coffee\n\nOld\n", "# Coffee\n\nNew")).toBe("# Coffee\n\nNew\n");
    expect(stripFrontMatter("# Heading\n\n---\nexample\n---\n")).toBe("# Heading\n\n---\nexample\n---");
    expect(stripFrontMatter("---\nNo closing delimiter\n")).toBe("---\nNo closing delimiter");
  });
});

it("uses the configured content author without inheriting a parent git target", () => {
  vi.stubEnv("CONTENT_REFRESH_AUTHOR_NAME", "  Coffee Editorial Team  ");
  vi.stubEnv("CONTENT_REFRESH_AUTHOR_EMAIL", "editor@example.com");
  vi.stubEnv("GIT_DIR", "/wrong/repo/.git");
  expect(contentAuthor()).toEqual({ name: "Coffee Editorial Team", email: "editor@example.com" });
  const env = gitEnv({ gitDir: "/actual/repo/.git", workTree: "/actual/repo" });
  expect(env.GIT_DIR).toBe("/actual/repo/.git");
  expect(env.GIT_AUTHOR_NAME).toBe("Coffee Editorial Team");
  expect(env.GIT_COMMITTER_EMAIL).toBe("editor@example.com");
});
