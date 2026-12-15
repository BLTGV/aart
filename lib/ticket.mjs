import crypto from "node:crypto";

export function generateEd25519Keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
  });
  return { publicKey, privateKey };
}

function b64uEncode(buf) {
  return Buffer.from(buf).toString("base64url");
}

function b64uDecode(str) {
  return Buffer.from(str, "base64url");
}

export function mintViewerTicket(privateKeyPem, claims, nowSec = Math.floor(Date.now() / 1000)) {
  const requestedTtl = claims.ttlSeconds === undefined ? 300 : claims.ttlSeconds;
  if (!Number.isFinite(requestedTtl) || requestedTtl <= 0) throw new Error("Invalid ticket TTL");
  if (!Number.isSafeInteger(claims.versionNum) || claims.versionNum <= 0) {
    throw new Error("Invalid ticket versionNum");
  }
  const ttl = Math.min(Math.max(requestedTtl, 30), 3600);
  const payload = {
    v: 1,
    partition: String(claims.partition),
    slug: String(claims.slug),
    versionNum: claims.versionNum,
    viewer: String(claims.viewer || "viewer"),
    iat: nowSec,
    exp: nowSec + ttl
  };
  const encoded = b64uEncode(JSON.stringify(payload));
  const sig = crypto.sign(null, Buffer.from(encoded, "utf8"), privateKeyPem);
  return `${encoded}.${b64uEncode(sig)}`;
}

export function verifyViewerTicket(publicKeyPem, token, expected = {}, nowSec = Math.floor(Date.now() / 1000)) {
  if (typeof token !== "string" || !token.includes(".")) {
    throw new Error("invalid_ticket_format");
  }
  const parts = token.split(".");
  if (parts.length !== 2) throw new Error("invalid_ticket_format");
  const [encoded, sigB64] = parts;
  const ok = crypto.verify(null, Buffer.from(encoded, "utf8"), publicKeyPem, b64uDecode(sigB64));
  if (!ok) throw new Error("invalid_ticket_signature");

  let payload;
  try {
    payload = JSON.parse(b64uDecode(encoded).toString("utf8"));
  } catch {
    throw new Error("invalid_ticket_payload");
  }
  if (!payload || payload.v !== 1) throw new Error("unsupported_ticket_version");
  if (!Number.isFinite(payload.exp) || payload.exp <= nowSec) throw new Error("ticket_expired");
  if (expected.partition && payload.partition !== expected.partition) throw new Error("ticket_partition_mismatch");
  if (expected.slug && payload.slug !== expected.slug) throw new Error("ticket_slug_mismatch");
  if (!Number.isSafeInteger(payload.versionNum) || payload.versionNum <= 0) {
    throw new Error("invalid_ticket_artifact_version");
  }
  if (expected.versionNum !== undefined && payload.versionNum !== expected.versionNum) {
    throw new Error("ticket_version_mismatch");
  }
  return payload;
}
