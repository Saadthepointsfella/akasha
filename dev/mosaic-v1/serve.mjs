import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { brotliCompressSync, gzipSync, constants as zlibConstants } from "node:zlib";

const here = import.meta.dirname;
const dist = path.join(here, "dist");
const value = (flag, fallback) => {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : fallback;
};
const port = Number(value("--port", "4173"));
const api = new URL(value("--api", "http://127.0.0.1:7331"));
const mime = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".map": "application/json; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml", ".ttf": "font/ttf", ".woff": "font/woff", ".woff2": "font/woff2" };
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex").toUpperCase();
const encoded = new Map();

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://mosaic.local");
  if (url.pathname.startsWith("/api/")) {
    const proxy = http.request({
      protocol: api.protocol,
      hostname: api.hostname,
      port: api.port,
      method: req.method,
      path: `${url.pathname}${url.search}`,
      headers: { ...req.headers, host: api.host },
    }, (upstream) => {
      res.writeHead(upstream.statusCode ?? 502, upstream.headers);
      upstream.pipe(res);
    });
    proxy.on("error", (cause) => {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ schemaVersion: "akasha.ui.error.v0.1", error: "proxy_failed", message: String(cause) }));
    });
    req.pipe(proxy);
    return;
  }
  const requested = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  const file = path.resolve(dist, requested);
  if (!file.startsWith(`${dist}${path.sep}`) && file !== path.join(dist, "index.html")) {
    res.writeHead(403).end("forbidden"); return;
  }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(`frontend asset not found: ${requested}`); return;
  }
  const chosen = file;
  const source = fs.readFileSync(chosen), hash = sha256(source), etag = `"${hash}"`, requestedHash = url.searchParams.get("v");
  const immutable = requestedHash === hash;
  const cacheControl = immutable ? "public, max-age=31536000, immutable" : chosen.endsWith("index.html") ? "no-cache" : "public, max-age=0, must-revalidate";
  if (req.headers["if-none-match"] === etag) { res.writeHead(304, { etag, "cache-control": cacheControl, vary: "accept-encoding" }); res.end(); return; }
  const accepts = String(req.headers["accept-encoding"] ?? "").toLowerCase();
  const encoding = accepts.includes("br") ? "br" : accepts.includes("gzip") ? "gzip" : null;
  let payload = source;
  if (encoding) { const key = `${hash}:${encoding}`; payload = encoded.get(key) ?? (encoding === "br" ? brotliCompressSync(source, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } }) : gzipSync(source, { level: 6 })); encoded.set(key, payload); }
  const headers = { "content-type": mime[path.extname(chosen)] ?? "application/octet-stream", "content-length": payload.byteLength, "cache-control": cacheControl, etag, vary: "accept-encoding" };
  if (encoding) headers["content-encoding"] = encoding;
  res.writeHead(200, headers); res.end(payload);
});
server.listen(port, "127.0.0.1", () => console.log(`MOSAIC_V1_URL=http://127.0.0.1:${port} API=${api.origin}`));
