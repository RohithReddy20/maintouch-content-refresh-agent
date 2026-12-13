import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { Readable, Transform, pipeline } from "node:stream";
import { resolvePublicUrl } from "./public-url.js";


/** Each request pins the checked DNS result. Redirects are handled and checked by PoliteFetcher. */
export async function publicFetch(input: string, init: RequestInit, maxBytes = 5 * 1024 * 1024): Promise<Response> {
  const signal = init.signal ?? AbortSignal.timeout(20_000);
  const { url, addresses } = await resolvePublicUrl(input, undefined, signal);
  signal.throwIfAborted();
  return new Promise<Response>((resolve, reject) => {
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = request(url, {
      method: "GET",
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      // A direct agent keeps environment proxy settings and pooled sockets out of address selection.
      agent: false,
      signal,
      lookup: (_hostname, options, callback) => {
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0]!.address, addresses[0]!.family);
      },
    }, (res) => {
      try {
        const status = res.statusCode ?? 0;
        if (status < 200 || status > 599) throw new Error("Upstream returned an invalid HTTP status");
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) value.forEach(item => headers.append(name, item));
          else if (value !== undefined) headers.set(name, value);
        }
        const noBody = status === 204 || status === 205 || status === 304;
        if (noBody) {
          res.resume();
          resolve(new Response(null, { status, headers }));
          return;
        }
        const encoding = headers.get("content-encoding")?.trim().toLowerCase();
        let body: Readable = res;
        if (encoding && encoding !== "identity") {
          // Bound both the wire representation and the decoded stream consumed by the fetcher.
          const decoder = encoding === "gzip" || encoding === "x-gzip" ? createGunzip()
            : encoding === "deflate" ? createInflate()
            : encoding === "br" ? createBrotliDecompress() : null;
          if (!decoder) throw new Error("Unsupported HTTP content encoding");
          let wireBytes = 0;
          const bounded = new Transform({
            transform(chunk: Buffer, _encoding, done) {
              wireBytes += chunk.length;
              if (wireBytes > maxBytes) done(new Error(`response exceeds ${maxBytes} bytes`));
              else done(null, chunk);
            },
          });
          body = pipeline(res, bounded, decoder, () => {});
          headers.delete("content-encoding");
          headers.delete("content-length");
        }
        resolve(new Response(Readable.toWeb(body) as ReadableStream<Uint8Array>, { status, headers }));
      } catch (err) {
        res.destroy();
        reject(err);
      }
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      reject(new Error("Website requested an unsupported protocol upgrade"));
    });
    req.on("error", reject);
    req.end();
  });
}
