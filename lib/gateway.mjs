import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { verifyViewerTicket } from "./ticket.mjs";
import { validArtifactRef, validOriginHost } from "./v2-store.mjs";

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

const ARTIFACT_CSP = [
  "default-src 'self' blob: data:",
  "script-src 'self' 'unsafe-inline' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "worker-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join("; ");

function readSessionCookie(header, name) {
  let value;
  for (const part of (header ?? "").split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1 || part.slice(0, idx).trim() !== name) continue;
    if (value !== undefined) return null;
    try {
      value = decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      return null;
    }
  }
  return value;
}

function readHost(header) {
  const match = /^([a-z0-9.-]+)(?::([0-9]{1,5}))?$/i.exec(header ?? "");
  if (!match || (match[2] && Number(match[2]) > 65535)) return null;
  const host = match[1].toLowerCase();
  return validOriginHost(host) ? host : null;
}

function signCookieValue(secret, payload) {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const mac = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${mac}`;
}

function verifyCookieValue(secret, raw, nowSec = Math.floor(Date.now() / 1000)) {
  if (!raw || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(raw)) return null;
  const [encoded, mac] = raw.split(".");
  const expected = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!payload || !Number.isFinite(payload.exp) || payload.exp <= nowSec) return null;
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
  if (!(Buffer.isBuffer(cookieSecret) || typeof cookieSecret === "string") ||
      Buffer.byteLength(cookieSecret) < 32 || new Set(Buffer.from(cookieSecret)).size < 8) {
    throw new Error("Cookie secret must be at least 32 bytes generated with a cryptographic random source");
  }
  if (!Number.isSafeInteger(cookieTtlSeconds) || cookieTtlSeconds <= 0) {
    throw new Error("Cookie TTL must be a positive safe integer");
  }
  const root = path.resolve(storeRoot);
  const cookieName = secureCookies ? "__Host-aart_v" : "aart_v";

  function lookupHost(host) {
    const mapFile = path.join(root, "hosts", `${host}.json`);
    const ref = JSON.parse(fs.readFileSync(mapFile, "utf8"));
    if (!validArtifactRef(ref)) throw new Error("Invalid artifact host index");
    const versionDir = path.join(root, "blobs", ref.partition, ref.slug, `v${ref.versionNum}`);
    const manifest = JSON.parse(fs.readFileSync(path.join(versionDir, "manifest.json"), "utf8"));
    if (!validArtifactRef(manifest) || manifest.schema !== "aart-v2-manifest" ||
        manifest.originHost !== host || manifest.partition !== ref.partition ||
        manifest.slug !== ref.slug || manifest.versionNum !== ref.versionNum ||
        (manifest.expiresAt != null &&
          (typeof manifest.expiresAt !== "string" || !Number.isFinite(Date.parse(manifest.expiresAt))))) {
      throw new Error("Invalid artifact manifest");
    }
    return { ref, versionDir, manifest };
  }

  function serveRequest(req, res) {
    const base = "http://aart.invalid";
    const host = readHost(req.headers.host);
    let url;
    try {
      if (!host || !req.url?.startsWith("/") || req.url.startsWith("//") || req.url.includes("\\")) {
        throw new Error("Invalid request target");
      }
      url = new URL(req.url, base);
      if (url.origin !== base) throw new Error("Invalid request origin");
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Bad Request");
      return;
    }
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

    const { ref, versionDir, manifest } = lookupHost(host);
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
        res.end(status === 403 ? "Ticket does not match this artifact" : "Invalid or expired viewer ticket");
        return;
      }
    }

    // 2. Require an origin-scoped session unless the manifest is explicitly public
    if (manifest.accessMode !== "public") {
      const sess = verifyCookieValue(cookieSecret, readSessionCookie(req.headers.cookie, cookieName));
      if (
        !sess ||
        sess.partition !== ref.partition ||
        sess.slug !== ref.slug ||
        sess.versionNum !== ref.versionNum
      ) {
        res.writeHead(401, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
        res.end("Authentication required via viewer ticket");
        return;
      }
    }

    // 3. Serve static file from immutable files/ directory with the artifact CSP
    const filesRoot = path.join(versionDir, "files");
    let decodedPathname;
    try {
      decodedPathname = decodeURIComponent(url.pathname);
      if (decodedPathname.includes("\0")) throw new Error("Invalid path");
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
    if (!fs.lstatSync(resolved).isFile() || fs.realpathSync(resolved) !== path.join(fs.realpathSync(root), path.relative(root, resolved))) {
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
      "Content-Security-Policy": ARTIFACT_CSP,
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Opener-Policy": "same-origin",
      "X-Robots-Tag": "noindex, noarchive",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      "Cache-Control": "no-store"
    });
    res.end(req.method === "HEAD" ? undefined : bytes);
  }

  return function handleRequest(req, res) {
    res.setHeader("Cache-Control", "no-store");
    try {
      serveRequest(req, res);
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const missing = ["ENOENT", "ENOTDIR"].includes(error.code);
      res.writeHead(missing ? 404 : 500, { "Content-Type": "text/plain" });
      res.end(missing ? "Not Found" : "Internal Server Error");
    }
  };
}

export function startGatewayServer({ host = "127.0.0.1", port = 8250, ...opts }) {
  const server = http.createServer(createGatewayHandler(opts));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}
