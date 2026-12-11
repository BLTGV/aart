import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SAFE_SLUG = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const SAFE_PARTITION = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ACCESS_MODES = new Set(["private", "grant", "capability_link", "public"]);

function walkFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, base));
    } else if (entry.isFile()) {
      out.push({ full, rel: path.relative(base, full).split(path.sep).join("/") });
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

export function artifactOriginHost(partition, slug, versionNum, contentDomain = "aart.bzdr.dev") {
  const id = crypto
    .createHash("sha256")
    .update(`${partition}/${slug}/v${versionNum}`, "utf8")
    .digest("hex")
    .slice(0, 20);
  return `${id}.${contentDomain}`;
}

export async function vendorExternalAssets(html, targetDir, fetchImpl = fetch) {
  const pattern = /(<(?:script[^>]+src|link[^>]+href)=["'])(https:\/\/[^"']+)(["'])/gi;
  const matches = [...html.matchAll(pattern)];
  if (!matches.length) return { html, vendored: [] };

  const vendorDir = path.join(targetDir, "_vendor");
  fs.mkdirSync(vendorDir, { recursive: true });
  const cache = new Map();
  const vendored = [];
  let rewritten = html;

  for (const m of matches) {
    const url = m[2];
    if (!cache.has(url)) {
      const res = await fetchImpl(url);
      if (!res.ok) throw new Error(`Failed to vendor ${url}: HTTP ${res.status}`);
      const bytes = Buffer.from(await res.arrayBuffer());
      const hash = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 12);
      const parsed = new URL(url);
      const rawBase = path.basename(parsed.pathname) || "asset";
      const safeBase = rawBase.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48);
      const localName = `${hash}-${safeBase}`;
      fs.writeFileSync(path.join(vendorDir, localName), bytes);
      const rel = `./_vendor/${localName}`;
      cache.set(url, rel);
      vendored.push({ url, localPath: `_vendor/${localName}`, bytes: bytes.length });
    }
    rewritten = rewritten.replaceAll(url, cache.get(url));
  }

  return { html: rewritten, vendored };
}

export async function packVersionedArtifact({
  sourceDir,
  storeRoot,
  partition,
  slug,
  versionNum,
  accessMode = "private",
  note = "",
  initiative = null,
  itemShortId = null,
  sourceThread = null,
  ttlDays = null,
  vendor = false,
  contentDomain = "aart.bzdr.dev",
  fetchImpl = fetch
}) {
  if (!SAFE_PARTITION.test(partition)) throw new Error(`Invalid partition slug: ${partition}`);
  if (!SAFE_SLUG.test(slug)) throw new Error(`Invalid artifact slug: ${slug}`);
  if (!ACCESS_MODES.has(accessMode)) throw new Error(`Invalid accessMode: ${accessMode}`);

  const resolvedSrc = path.resolve(sourceDir);
  if (!fs.existsSync(path.join(resolvedSrc, "index.html"))) {
    throw new Error(`Artifact directory missing root index.html: ${resolvedSrc}`);
  }

  const slugRoot = path.join(path.resolve(storeRoot), "blobs", partition, slug);
  fs.mkdirSync(slugRoot, { recursive: true });

  // Determine next immutable version number if not explicitly provided
  let nextVersion = versionNum ? Number(versionNum) : 1;
  if (!versionNum) {
    const latestPath = path.join(slugRoot, "latest.json");
    if (fs.existsSync(latestPath)) {
      const latest = JSON.parse(fs.readFileSync(latestPath, "utf8"));
      nextVersion = Number(latest.versionNum || 0) + 1;
    }
  }
  if (!Number.isInteger(nextVersion) || nextVersion < 1) {
    throw new Error(`Invalid versionNum: ${nextVersion}`);
  }

  const versionDir = path.join(slugRoot, `v${nextVersion}`);
  if (fs.existsSync(versionDir)) {
    throw new Error(`Immutable version already exists: ${partition}/${slug}@v${nextVersion}`);
  }

  const filesDir = path.join(versionDir, "files");
  fs.mkdirSync(filesDir, { recursive: true });

  for (const file of walkFiles(resolvedSrc)) {
    const dest = path.join(filesDir, file.rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(file.full, dest);
  }

  let vendored = [];
  if (vendor) {
    const indexPath = path.join(filesDir, "index.html");
    const orig = fs.readFileSync(indexPath, "utf8");
    const res = await vendorExternalAssets(orig, filesDir, fetchImpl);
    fs.writeFileSync(indexPath, res.html, "utf8");
    vendored = res.vendored;
  }

  const finalFiles = walkFiles(filesDir);
  const manifestHasher = crypto.createHash("sha256");
  const fileEntries = [];
  for (const f of finalFiles) {
    const bytes = fs.readFileSync(f.full);
    const sha = crypto.createHash("sha256").update(bytes).digest("hex");
    manifestHasher.update(`${f.rel}\0${sha}\n`);
    fileEntries.push({ path: f.rel, bytes: bytes.length, sha256: sha });
  }
  const bundleSha256 = manifestHasher.digest("hex");
  const createdAt = new Date().toISOString();
  const expiresAt = ttlDays ? new Date(Date.now() + Number(ttlDays) * 86_400_000).toISOString() : null;
  const originHost = artifactOriginHost(partition, slug, nextVersion, contentDomain);
  const gatewayUri = `https://${originHost}/`;

  const manifest = {
    schema: "aart-v2-manifest",
    partition,
    slug,
    versionNum: nextVersion,
    accessMode,
    sha256: bundleSha256,
    originHost,
    gatewayUri,
    note,
    sourceThread,
    createdAt,
    expiresAt,
    revokedAt: null,
    vendored,
    files: fileEntries
  };

  fs.writeFileSync(path.join(versionDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

  // Index originHost -> (partition, slug, versionNum) for fast O(1) gateway dispatch
  const hostsDir = path.join(path.resolve(storeRoot), "hosts");
  fs.mkdirSync(hostsDir, { recursive: true });
  fs.writeFileSync(
    path.join(hostsDir, `${originHost}.json`),
    JSON.stringify({ partition, slug, versionNum: nextVersion }, null, 2) + "\n",
    "utf8"
  );

  fs.writeFileSync(
    path.join(slugRoot, "latest.json"),
    JSON.stringify({ partition, slug, versionNum: nextVersion, sha256: bundleSha256, gatewayUri, updatedAt: createdAt }, null, 2) + "\n",
    "utf8"
  );

  // Structured receipt directly accepted by `work artifact --file -`
  const receipt = {
    partition,
    ...(initiative ? { initiative } : {}),
    ...(itemShortId ? { itemShortId } : {}),
    slug,
    versionNum: nextVersion,
    accessMode,
    sha256: bundleSha256,
    gatewayUri,
    note,
    ...(sourceThread ? { sourceThread } : {}),
    ...(expiresAt ? { expiresAt } : {})
  };

  return { manifest, receipt, versionDir };
}

export function revokeVersionedArtifact(storeRoot, partition, slug, versionNum) {
  const manifestPath = path.join(path.resolve(storeRoot), "blobs", partition, slug, `v${versionNum}`, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Artifact version not found: ${partition}/${slug}@v${versionNum}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.revokedAt = new Date().toISOString();
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return manifest;
}
