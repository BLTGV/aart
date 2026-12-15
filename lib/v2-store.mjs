import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SAFE_SLUG = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const SAFE_PARTITION = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ACCESS_MODES = new Set(["private", "grant", "public"]);

const DNS_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function validOriginHost(host) {
  return typeof host === "string" && DNS_NAME.test(host);
}

export function validArtifactRef(ref) {
  return ref && typeof ref.partition === "string" && SAFE_PARTITION.test(ref.partition) &&
    typeof ref.slug === "string" && SAFE_SLUG.test(ref.slug) &&
    Number.isSafeInteger(ref.versionNum) && ref.versionNum > 0;
}

function resolveStorePath(dir) {
  try {
    fs.lstatSync(dir);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return path.join(resolveStorePath(path.dirname(dir)), path.basename(dir));
  }
  return fs.realpathSync(dir);
}

function containsPath(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
}

function publishJson(file, value, { exclusive = false } = {}) {
  const temp = fs.mkdtempSync(path.join(path.dirname(file), ".json-"));
  const staged = path.join(temp, "value.json");
  try {
    writeJson(staged, value);
    if (exclusive) fs.linkSync(staged, file);
    else fs.renameSync(staged, file);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function highestVersion(slugRoot) {
  let highest = 0;
  for (const entry of fs.readdirSync(slugRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^v[1-9][0-9]*$/.test(entry.name)) continue;
    const version = Number(entry.name.slice(1));
    if (Number.isSafeInteger(version) && fs.existsSync(path.join(slugRoot, entry.name, "manifest.json"))) {
      highest = Math.max(highest, version);
    }
  }
  return highest;
}

// A killed publisher leaves either no bundle, or a complete immutable bundle.
// Finish its indexes in routing order before another version can be allocated.
function finishPublication(slugRoot, hostsDir, partition, slug) {
  const pending = path.join(slugRoot, ".pending.json");
  const { versionNum, originHost } = JSON.parse(fs.readFileSync(pending));
  const ref = { partition, slug, versionNum };
  if (!validArtifactRef(ref) || !validOriginHost(originHost)) throw new Error("Invalid pending publication");
  const versionDir = path.join(slugRoot, `v${versionNum}`);
  if (fs.existsSync(versionDir)) {
    const m = JSON.parse(fs.readFileSync(path.join(versionDir, "manifest.json")));
    const matches = x => x.partition === partition && x.slug === slug && x.versionNum === versionNum;
    if (!matches(m) || m.originHost !== originHost) throw new Error("Pending manifest mismatch");
    const hostFile = path.join(hostsDir, `${originHost}.json`);
    if (!fs.existsSync(hostFile)) publishJson(hostFile, ref, { exclusive: true });
    else if (!matches(JSON.parse(fs.readFileSync(hostFile)))) throw new Error("Artifact host collision");
    if (versionNum === highestVersion(slugRoot)) {
      publishJson(path.join(slugRoot, "latest.json"), {
        ...ref, sha256: m.sha256, gatewayUri: m.gatewayUri, updatedAt: m.createdAt
      });
    }
  }
  fs.unlinkSync(pending);
}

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
  if (!validArtifactRef({ partition, slug, versionNum: versionNum === undefined ? 1 : versionNum })) {
    throw new Error("Invalid artifact partition, slug, or versionNum");
  }
  if (!ACCESS_MODES.has(accessMode)) throw new Error(`Invalid accessMode: ${accessMode}`);
  if (!validOriginHost(contentDomain) || !validOriginHost(`00000000000000000000.${contentDomain}`)) {
    throw new Error("Invalid content domain");
  }
  const expiry = ttlDays === null ? null : new Date(Date.now() + ttlDays * 86_400_000);
  if (expiry && (!Number.isFinite(ttlDays) || ttlDays <= 0 || !Number.isFinite(expiry.getTime()))) {
    throw new Error("Invalid ttlDays");
  }

  const sourcePath = path.resolve(sourceDir);
  const storePath = path.resolve(storeRoot);
  const resolvedSrc = fs.realpathSync(sourcePath);
  const resolvedStore = resolveStorePath(storePath);
  if (containsPath(sourcePath, storePath) || containsPath(resolvedSrc, resolvedStore)) {
    throw new Error("Artifact store must be outside the source directory");
  }
  if (!fs.lstatSync(path.join(resolvedSrc, "index.html"), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Artifact directory missing root index.html: ${resolvedSrc}`);
  }

  const slugRoot = path.join(resolvedStore, "blobs", partition, slug);
  const hostsDir = path.join(resolvedStore, "hosts");
  if (resolveStorePath(slugRoot) !== slugRoot || resolveStorePath(hostsDir) !== hostsDir) {
    throw new Error("Artifact store directories must not redirect through symlinks");
  }
  fs.mkdirSync(slugRoot, { recursive: true });
  const stage = fs.mkdtempSync(path.join(slugRoot, ".pack-"));
  try {
    const filesDir = path.join(stage, "files");
    fs.mkdirSync(filesDir);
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
    // flock locks this open file description. The OS releases it even on SIGKILL.
    const lock = fs.openSync(slugRoot, "r");
    try {
      const result = spawnSync("flock", ["-n", "3"], { stdio: ["ignore", "ignore", "ignore", lock] });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error("Could not lock artifact for publication. Retry the pack.");
      const pending = path.join(slugRoot, ".pending.json");
      if (fs.existsSync(pending)) finishPublication(slugRoot, hostsDir, partition, slug);
      const highest = highestVersion(slugRoot);
      const nextVersion = versionNum ?? highest + 1;
      if (!Number.isSafeInteger(nextVersion)) throw new Error("Artifact version exceeds the safe integer range");
      const versionDir = path.join(slugRoot, `v${nextVersion}`);
      if (fs.lstatSync(versionDir, { throwIfNoEntry: false })) {
        throw new Error(`Immutable version already exists: ${partition}/${slug}@v${nextVersion}`);
      }
      const createdAt = new Date().toISOString();
      const expiresAt = expiry?.toISOString() ?? null;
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

      writeJson(path.join(stage, "manifest.json"), manifest);
      fs.mkdirSync(hostsDir, { recursive: true });
      const hostFile = path.join(hostsDir, `${originHost}.json`);
      if (fs.lstatSync(hostFile, { throwIfNoEntry: false })) {
        throw Object.assign(new Error("Artifact host already exists"), { code: "EEXIST" });
      }
      fs.chmodSync(stage, 0o777 & ~process.umask());
      publishJson(pending, { versionNum: nextVersion, originHost });
      fs.renameSync(stage, versionDir);
      finishPublication(slugRoot, hostsDir, partition, slug);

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
    } finally {
      fs.closeSync(lock);
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

export function revokeVersionedArtifact(storeRoot, partition, slug, versionNum) {
  if (!validArtifactRef({ partition, slug, versionNum })) {
    throw new Error("Invalid artifact partition, slug, or versionNum");
  }
  const manifestPath = path.join(path.resolve(storeRoot), "blobs", partition, slug, `v${versionNum}`, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Artifact version not found: ${partition}/${slug}@v${versionNum}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.revokedAt = new Date().toISOString();
  publishJson(manifestPath, manifest);
  return manifest;
}
