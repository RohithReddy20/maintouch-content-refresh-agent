import { ApiError } from "../api/errors.js";
import { validatePublicUrl } from "../crawler/public-url.js";

export function publicUrl(input: string, field: "siteUrl" | "sitemapUrl") {
  try {
    const url = validatePublicUrl(input);
    url.hostname = url.hostname.replace(/\.$/, "");
    return url;
  } catch (err) {
    throw new ApiError(400, "validation_error", `Invalid ${field}. ${err instanceof Error ? err.message : "Enter a public HTTP or HTTPS URL."}`, { field });
  }
}

export function sitemapFor(site: URL, input?: string) {
  const sitemap = input ? publicUrl(input, "sitemapUrl") : new URL("/sitemap.xml", site);
  if (sitemap.origin !== site.origin) {
    throw new ApiError(400, "validation_error", "The sitemap must be on the same origin as the website.", { field: "sitemapUrl" });
  }
  return sitemap.href;
}
