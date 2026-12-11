import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { verifyViewerTicket } from "./ticket.mjs";

const MIME = new Map([
  [".avif", "image/avif"],
  [".css", "text/css; charset=utf-8"],
  [".gif", "image/gif"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".txt", "text/plain; charset=utf-8"],
  [".webm", "video/webm"],
  [".webp", "image/webp"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"]
]);

const AIRGAPPED_CSP = [
  "default-src 'self' blob: data:",
  "script-src 'self' 'unsafe-inline' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join("; ");

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function signCookieValue(secret, payload) {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const mac = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${mac}`;
}

function verifyCookieValue(secret, raw, nowSec = Math.floor(Date.now() / 1000)) {
  if (!raw || !raw.includes(".")) return null;
  const [encoded, mac] = raw.split(".");
  const expected = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!payload || typeof payload.exp !== "number" || payload.exp <= nowSec) return null;
    return payload;
  } catch {
    return null;
  }
}

export function createGatewayHandler({
  storeRoot,
  publicKeyPem,
  cookieSecret = crypto.randomBytes(32),
  cookieTtlSeconds = 900,
  secureCookies = true
}) {
  const root = path.resolve(storeRoot);
  const cookieName = secureCookies ? "__Host-aart_v" : "aart_v";

  function lookupHost(hostHeader) {
    const hostOnly = String(hostHeader || "").split(":")[0].toLowerCase();
    if (!hostOnly || !/^[a-z0-9.-]+$/.test(hostOnly) || hostOnly.includes("..")) return null;
    const mapFile = path.join(root, "hosts", `${hostOnly}.json`);
    if (!fs.existsSync(mapFile)) return null;
    const ref = JSON.parse(fs.readFileSync(mapFile, "utf8"));
    const versionDir = path.join(root, "blobs", ref.partition, ref.slug, `v${ref.versionNum}`);
    const manifestPath = path.join(versionDir, "manifest.json");
    if (!fs.existsSync(manifestPath)) return null;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    return { ref, versionDir, manifest };
  }

  return function handleRequest(req, res) {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (url.pathname === "/_aart/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "aart-v2-gateway" }));
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("Method Not Allowed");
      return;
    }

    const entry = lookupHost(req.headers.host);
    if (!entry) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Artifact origin not found");
      return;
    }

    const { ref, versionDir, manifest } = entry;
    if (manifest.revokedAt) {
      res.writeHead(410, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
      res.end("Artifact revoked");
      return;
    }
    if (manifest.expiresAt && Date.parse(manifest.expiresAt) <= Date.now()) {
      res.writeHead(410, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
      res.end("Artifact expired");
      return;
    }

    // 1. Ticket exchange endpoint -> sets host-only cookie scoped to THIS artifact origin and 302 redirects to /
    if (url.pathname === "/_aart/enter") {
      const ticket = url.searchParams.get("ticket");
      try {
        const claims = verifyViewerTicket(publicKeyPem, ticket, {
          partition: ref.partition,
          slug: ref.slug,
          versionNum: ref.versionNum
        });
        const nowSec = Math.floor(Date.now() / 1000);
        const val = signCookieValue(cookieSecret, {
          partition: ref.partition,
          slug: ref.slug,
          versionNum: ref.versionNum,
          viewer: claims.viewer,
          exp: nowSec + cookieTtlSeconds
        });
        const cookieFlags = [
          `${cookieName}=${encodeURIComponent(val)}`,
          "Path=/",
          "HttpOnly",
          "SameSite=Lax",
          `Max-Age=${cookieTtlSeconds}`,
          ...(secureCookies ? ["Secure"] : [])
        ].join("; ");
        res.writeHead(302, {
          Location: "/",
          "Set-Cookie": cookieFlags,
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer"
        });
        res.end();
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "forbidden";
        const status = msg.includes("mismatch") ? 403 : 401;
        res.writeHead(status, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
        res.end(msg);
        return;
      }
    }

    // 2. Enforce origin-scoped cookie for private/grant artifacts
    if (manifest.accessMode === "private" || manifest.accessMode === "grant") {
      const cookies = parseCookies(req.headers.cookie);
      const sess = verifyCookieValue(cookieSecret, cookies[cookieName]);
      if (
        !sess ||
        sess.partition !== ref.partition ||
        sess.slug !== ref.slug ||
        Number(sess.versionNum) !== Number(ref.versionNum)
      ) {
        res.writeHead(401, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
        res.end("Authentication required via viewer ticket");
        return;
      }
    }

    // 3. Serve static file from immutable files/ directory with strict airgapped CSP
    const filesRoot = path.join(versionDir, "files");
    let decodedPathname;
    try {
      decodedPathname = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Bad Request");
      return;
    }
    const relPath = decodedPathname === "/"
      ? "index.html"
      : decodedPathname.endsWith("/")
        ? `${decodedPathname.replace(/^\/+/, "")}index.html`
        : decodedPathname.replace(/^\/+/, "");
    const resolved = path.resolve(filesRoot, relPath);
    if (!resolved.startsWith(filesRoot + path.sep)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden");
      return;
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
      return;
    }

    const ext = path.extname(resolved).toLowerCase();
    const contentType = MIME.get(ext) || "application/octet-stream";
    const bytes = fs.readFileSync(resolved);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": String(bytes.length),
      "Content-Security-Policy": AIRGAPPED_CSP,
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Opener-Policy": "same-origin",
      "X-Robots-Tag": "noindex, noarchive",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      "Cache-Control": "private, max-age=60, must-revalidate"
    });
    res.end(req.method === "HEAD" ? undefined : bytes);
  };
}

export function startGatewayServer({ host = "127.0.0.1", port = 8250, ...opts }) {
  const server = http.createServer(createGatewayHandler(opts));
  return new Promise((resolve) => {
    server.listen(port, host, () => resolve(server));
  });
}
