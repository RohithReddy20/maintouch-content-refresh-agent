import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/** Public Internet addresses only. This crawler must not reach the host's private network. */
export function isPublicAddress(address: string): boolean {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(ip) === 4) {
    const [a = 0, b = 0, c = 0] = ip.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 192 && b === 88 && c === 99) || (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113));
  }
  if (isIP(ip) === 6 && !ip.includes("%")) {
    // Compare numeric network prefixes so compressed and expanded DNS answers agree.
    const [first, second] = ip.split(":", 2);
    const network = Number.parseInt(first || "0", 16);
    const subnet = Number.parseInt(second || "0", 16);
    return network >= 0x2000 && network <= 0x3fff &&
      !(network === 0x2001 && (subnet < 0x200 || subnet === 0xdb8)) &&
      network !== 0x2002 && !(network === 0x3fff && subnet < 0x1000);
  }
  return false;
}

/** Syntactic validation without DNS; safe to use in synchronous request validation. */
export function validatePublicUrl(input: string): URL {
  const url = new URL(input);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Use an http:// or https:// website URL");
  if (url.username || url.password) throw new Error("Website URLs cannot contain credentials");
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isIP(host)) {
    if (!isPublicAddress(host)) throw new Error("Website URLs must use a public Internet address");
  } else if (!host.includes(".") || /(?:^|\.)(?:localhost|local|internal|test|invalid|example)$/.test(host)) {
    throw new Error("Website URLs must use a public Internet hostname");
  }
  url.hash = "";
  return url;
}

/** Allow canonical www aliases and HTTP to HTTPS upgrades on the website's configured port. */
export function isSameCrawlSite(candidate: string, website: string): boolean {
  try {
    const site = new URL(website);
    const target = new URL(candidate, site);
    const host = (u: URL) => u.hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
    return (target.protocol === "http:" || target.protocol === "https:") && !target.username && !target.password &&
      host(target) === host(site) && target.port === site.port &&
      (site.protocol === "http:" || target.protocol === site.protocol);
  } catch {
    return false;
  }
}

export type AddressResolver = (hostname: string) => Promise<{ address: string; family: number }[]>;

/** Resolve once, validate every returned address, then pass this result to a pinned transport. */
export async function resolvePublicUrl(
  input: string,
  resolve: AddressResolver = (host) => lookup(host, { all: true }),
  signal: AbortSignal = AbortSignal.timeout(10_000),
) {
  const url = validatePublicUrl(input);
  signal.throwIfAborted();
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(hostname);
  if (family) return { url, addresses: [{ address: hostname, family }] };
  // getaddrinfo cannot be cancelled. Stop waiting at the deadline and never connect after it.
  const addresses = await new Promise<Awaited<ReturnType<AddressResolver>>>((complete, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    Promise.resolve().then(() => resolve(hostname)).then(complete, reject)
      .finally(() => signal.removeEventListener("abort", aborted));
  });
  if (!addresses.length || addresses.some((entry) => isIP(entry.address) !== entry.family || !isPublicAddress(entry.address))) {
    throw new Error("Website hostname resolves to a private or reserved address");
  }
  return { url, addresses };
}

export async function assertPublicUrl(input: string): Promise<URL> {
  return (await resolvePublicUrl(input)).url;
}
