import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createGatewayHandler, startGatewayServer } from "../lib/gateway.mjs";
import { generateEd25519Keypair, mintViewerTicket, verifyViewerTicket } from "../lib/ticket.mjs";
import { artifactOriginHost, packVersionedArtifact, revokeVersionedArtifact } from "../lib/v2-store.mjs";

function makeTempDir(prefix = "aart-v2-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpRequest({ port, hostHeader, method = "GET", reqPath = "/", headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers: {
          ...(hostHeader ? { Host: hostHeader } : {}),
          ...headers
        }
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

test("v2 pack creates immutable v1/v2 bundles, refuses overwrite, and emits work-ledger receipt", async () => {
  const tmp = makeTempDir();
  const src1 = path.join(tmp, "src1");
  const src2 = path.join(tmp, "src2");
  const store = path.join(tmp, "store");
  fs.mkdirSync(src1, { recursive: true });
  fs.mkdirSync(src2, { recursive: true });
  fs.writeFileSync(path.join(src1, "index.html"), "<!doctype html><h1>v1</h1>");
  fs.writeFileSync(path.join(src1, "data.json"), JSON.stringify({ a: 1 }));
  fs.writeFileSync(path.join(src2, "index.html"), "<!doctype html><h1>v2</h1>");

  const r1 = await packVersionedArtifact({
    sourceDir: src1,
    storeRoot: store,
    partition: "recon-internal",
    slug: "margin-brief",
    accessMode: "private",
    initiative: "REC",
    itemShortId: "REC-42",
    note: "Initial draft",
    sourceThread: "t3-thread://v2/test/thread-1",
    ttlDays: 30,
    contentDomain: "aart.bzdr.dev"
  });

  assert.equal(r1.receipt.partition, "recon-internal");
  assert.equal(r1.receipt.initiative, "REC");
  assert.equal(r1.receipt.itemShortId, "REC-42");
  assert.equal(r1.receipt.slug, "margin-brief");
  assert.equal(r1.receipt.versionNum, 1);
  assert.equal(r1.receipt.accessMode, "private");
  assert.match(r1.receipt.sha256, /^[a-f0-9]{64}$/);
  assert.equal(r1.receipt.gatewayUri, `https://${artifactOriginHost("recon-internal", "margin-brief", 1, "aart.bzdr.dev")}/`);
  assert.equal(r1.receipt.note, "Initial draft");
  assert.equal(r1.receipt.sourceThread, "t3-thread://v2/test/thread-1");
  assert.ok(Date.parse(r1.receipt.expiresAt) > Date.now());

  // Refusal to overwrite immutable v1
  await assert.rejects(
    () =>
      packVersionedArtifact({
        sourceDir: src2,
        storeRoot: store,
        partition: "recon-internal",
        slug: "margin-brief",
        versionNum: 1
      }),
    /Immutable version already exists/
  );

  // Auto-increment to v2 with distinct origin host and digest
  const r2 = await packVersionedArtifact({
    sourceDir: src2,
    storeRoot: store,
    partition: "recon-internal",
    slug: "margin-brief"
  });
  assert.equal(r2.receipt.versionNum, 2);
  assert.notEqual(r2.receipt.sha256, r1.receipt.sha256);
  assert.notEqual(r2.receipt.gatewayUri, r1.receipt.gatewayUri);

  // Packing identical src1 into a fresh store produces identical deterministic bundle sha256
  const store2 = path.join(tmp, "store2");
  const r1Repeat = await packVersionedArtifact({
    sourceDir: src1,
    storeRoot: store2,
    partition: "recon-internal",
    slug: "margin-brief"
  });
  assert.equal(r1Repeat.receipt.sha256, r1.receipt.sha256);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("v2 pack --vendor downloads and rewrites external script and stylesheet URLs into _vendor/", async () => {
  const tmp = makeTempDir();
  const src = path.join(tmp, "src");
  const store = path.join(tmp, "store");
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(
    path.join(src, "index.html"),
    `<!doctype html><html><head>
      <link rel="stylesheet" href="https://cdn.example.test/styles/app.css">
      <script src="https://cdn.example.test/js/chart.min.js"></script>
    </head><body><main>Report</main></body></html>`
  );

  const mockAssets = new Map([
    ["https://cdn.example.test/styles/app.css", "body { color: #111; }"],
    ["https://cdn.example.test/js/chart.min.js", "window.Chart = {};"]
  ]);
  const fetchImpl = async (url) => {
    const body = mockAssets.get(url);
    if (!body) return { ok: false, status: 404 };
    const buf = Buffer.from(body, "utf8");
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
    };
  };

  const { manifest, versionDir } = await packVersionedArtifact({
    sourceDir: src,
    storeRoot: store,
    partition: "blt-ops",
    slug: "vendored-demo",
    vendor: true,
    fetchImpl
  });

  assert.equal(manifest.vendored.length, 2);
  const rewrittenHtml = fs.readFileSync(path.join(versionDir, "files", "index.html"), "utf8");
  assert.doesNotMatch(rewrittenHtml, /https:\/\/cdn\.example\.test/);
  assert.match(rewrittenHtml, /\.\/_vendor\/[a-f0-9]{12}-app\.css/);
  assert.match(rewrittenHtml, /\.\/_vendor\/[a-f0-9]{12}-chart\.min\.js/);
  for (const item of manifest.vendored) {
    assert.ok(fs.existsSync(path.join(versionDir, "files", item.localPath)));
  }

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("Ed25519 viewer tickets verify valid claims and reject tampered, expired, or mismatched claims", () => {
  const { publicKey, privateKey } = generateEd25519Keypair();
  const now = 1_800_000_000;
  const ticket = mintViewerTicket(
    privateKey,
    { partition: "casey-private", slug: "tax-model", versionNum: 3, viewer: "casey", ttlSeconds: 120 },
    now
  );

  const verified = verifyViewerTicket(
    publicKey,
    ticket,
    { partition: "casey-private", slug: "tax-model", versionNum: 3 },
    now + 60
  );
  assert.equal(verified.viewer, "casey");
  assert.equal(verified.versionNum, 3);

  // Expired
  assert.throws(
    () => verifyViewerTicket(publicKey, ticket, { partition: "casey-private" }, now + 121),
    /ticket_expired/
  );
  // Tampered signature
  const [payload, sig] = ticket.split(".");
  const badSig = (sig[0] === "A" ? "B" : "A") + sig.slice(1);
  assert.throws(() => verifyViewerTicket(publicKey, `${payload}.${badSig}`, {}, now + 10), /invalid_ticket_signature/);
  // Mismatched partition / slug / version
  assert.throws(
    () => verifyViewerTicket(publicKey, ticket, { partition: "blt-ops" }, now + 10),
    /ticket_partition_mismatch/
  );
  assert.throws(
    () => verifyViewerTicket(publicKey, ticket, { slug: "other-slug" }, now + 10),
    /ticket_slug_mismatch/
  );
  assert.throws(
    () => verifyViewerTicket(publicKey, ticket, { versionNum: 2 }, now + 10),
    /ticket_version_mismatch/
  );
});

test("v2 gateway enforces per-artifact tickets, host-only cookies, artifact CSP, 405, and 410 revocation", async () => {
  const tmp = makeTempDir();
  const srcPriv = path.join(tmp, "src-priv");
  const srcPub = path.join(tmp, "src-pub");
  const store = path.join(tmp, "store");
  fs.mkdirSync(srcPriv, { recursive: true });
  fs.mkdirSync(srcPub, { recursive: true });
  fs.writeFileSync(path.join(srcPriv, "index.html"), "<!doctype html><title>Private</title><h1>Secret Brief</h1>");
  fs.writeFileSync(path.join(srcPriv, "app.js"), "console.log('ok');");
  fs.writeFileSync(path.join(srcPub, "index.html"), "<!doctype html><h1>Public Brief</h1>");

  const privArt = await packVersionedArtifact({
    sourceDir: srcPriv,
    storeRoot: store,
    partition: "casey-private",
    slug: "q4-numbers",
    accessMode: "private"
  });
  const pubArt = await packVersionedArtifact({
    sourceDir: srcPub,
    storeRoot: store,
    partition: "blt-ops",
    slug: "public-memo",
    accessMode: "public"
  });

  const { publicKey, privateKey } = generateEd25519Keypair();
  const server = await startGatewayServer({
    host: "127.0.0.1",
    port: 0,
    storeRoot: store,
    publicKeyPem: publicKey,
    secureCookies: false
  });
  const port = server.address().port;

  try {
    // Health endpoint
    const health = await httpRequest({ port, reqPath: "/_aart/health" });
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).ok, true);

    // Private artifact requires cookie
    const unauth = await httpRequest({ port, hostHeader: privArt.manifest.originHost, reqPath: "/" });
    assert.equal(unauth.status, 401);

    // Public artifact renders without cookie and carries artifact CSP
    const pubRes = await httpRequest({ port, hostHeader: pubArt.manifest.originHost, reqPath: "/" });
    assert.equal(pubRes.status, 200);
    assert.equal(pubRes.headers["cache-control"], "no-store");
    assert.match(pubRes.body, /Public Brief/);
    assert.match(pubRes.headers["content-security-policy"], /connect-src 'self'/);

    // Cross-artifact ticket rejected with 403
    const wrongTicket = mintViewerTicket(privateKey, {
      partition: "blt-ops",
      slug: "public-memo",
      versionNum: 1,
      viewer: "casey"
    });
    const wrongEnter = await httpRequest({
      port,
      hostHeader: privArt.manifest.originHost,
      reqPath: `/_aart/enter?ticket=${encodeURIComponent(wrongTicket)}`
    });
    assert.equal(wrongEnter.status, 403);

    // Valid ticket exchanges for HttpOnly host-only cookie and 302 to /
    const validTicket = mintViewerTicket(privateKey, {
      partition: "casey-private",
      slug: "q4-numbers",
      versionNum: 1,
      viewer: "casey"
    });
    const enter = await httpRequest({
      port,
      hostHeader: privArt.manifest.originHost,
      reqPath: `/_aart/enter?ticket=${encodeURIComponent(validTicket)}`
    });
    assert.equal(enter.status, 302);
    assert.equal(enter.headers.location, "/");
    const setCookie = Array.isArray(enter.headers["set-cookie"])
      ? enter.headers["set-cookie"][0]
      : enter.headers["set-cookie"];
    assert.match(setCookie, /^aart_v=[^;]+; Path=\/; HttpOnly; SameSite=Lax;/);
    const cookiePair = setCookie.split(";")[0];

    // Authenticated GET / serves index.html with strict CSP + noindex
    const okGet = await httpRequest({
      port,
      hostHeader: privArt.manifest.originHost,
      reqPath: "/",
      headers: { Cookie: `unrelated=%ZZ; ${cookiePair}` }
    });
    assert.equal(okGet.status, 200);
    assert.equal(okGet.headers["cache-control"], "no-store");
    assert.match(okGet.headers["content-security-policy"], /worker-src 'none'/);
    const privateRequest = (options = {}) =>
      httpRequest({ port, hostHeader: privArt.manifest.originHost, ...options });

    assert.equal((await privateRequest({ headers: { Cookie: "aart_v=%ZZ" } })).status, 401);
    assert.equal((await privateRequest({ headers: { Cookie: `${cookiePair}; ${cookiePair}` } })).status, 401);
    assert.equal((await privateRequest({ reqPath: "/%00", headers: { Cookie: cookiePair } })).status, 400);
    assert.equal((await privateRequest({ reqPath: "//elsewhere.test/" })).status, 400);
    assert.equal((await privateRequest({ hostHeader: `${privArt.manifest.originHost}:bad` })).status, 400);
    assert.equal((await privateRequest({ hostHeader: `${privArt.manifest.originHost}:${port}` })).status, 401);

    const manifestFile = path.join(privArt.versionDir, "manifest.json");
    const hostFile = path.join(store, "hosts", `${privArt.manifest.originHost}.json`);
    const hostIndex = fs.readFileSync(hostFile);
    for (const accessMode of ["grant", "capability_link", "unknown", undefined]) {
      fs.writeFileSync(manifestFile, JSON.stringify({ ...privArt.manifest, accessMode }));
      assert.equal((await privateRequest()).status, 401);
      assert.equal((await privateRequest({ method: "HEAD", headers: { Cookie: cookiePair } })).status, 200);
    }
    fs.writeFileSync(manifestFile, "{");
    assert.equal((await privateRequest()).status, 500);
    fs.writeFileSync(manifestFile, JSON.stringify(privArt.manifest));
    fs.writeFileSync(hostFile, JSON.stringify({ partition: "..", slug: "elsewhere", versionNum: 1 }));
    assert.equal((await privateRequest()).status, 500);
    fs.writeFileSync(hostFile, hostIndex);
    const movedIndex = path.join(tmp, "moved-index.html");
    fs.renameSync(path.join(privArt.versionDir, "files", "index.html"), movedIndex);
    fs.symlinkSync(movedIndex, path.join(privArt.versionDir, "files", "index.html"));
    assert.equal((await privateRequest({ headers: { Cookie: cookiePair } })).status, 404);
    fs.unlinkSync(path.join(privArt.versionDir, "files", "index.html"));
    fs.renameSync(movedIndex, path.join(privArt.versionDir, "files", "index.html"));
    assert.match(okGet.body, /Secret Brief/);
    assert.match(okGet.headers["content-security-policy"], /connect-src 'self'/);
    assert.match(okGet.headers["content-security-policy"], /form-action 'none'/);
    assert.match(okGet.headers["content-security-policy"], /frame-ancestors 'none'/);
    assert.equal(okGet.headers["x-robots-tag"], "noindex, noarchive");
    assert.equal(okGet.headers["referrer-policy"], "no-referrer");

    // Static asset works; directory traversal blocked
    const jsGet = await httpRequest({
      port,
      hostHeader: privArt.manifest.originHost,
      reqPath: "/app.js",
      headers: { Cookie: cookiePair }
    });
    assert.equal(jsGet.status, 200);
    assert.match(jsGet.body, /console\.log/);

    const travNorm = await httpRequest({
      port,
      hostHeader: privArt.manifest.originHost,
      reqPath: "/%2e%2e/manifest.json",
      headers: { Cookie: cookiePair }
    });
    assert.equal(travNorm.status, 404);

    const travEsc = await httpRequest({
      port,
      hostHeader: privArt.manifest.originHost,
      reqPath: "/sub/%2e%2e%2f%2e%2e%2fmanifest.json",
      headers: { Cookie: cookiePair }
    });
    assert.equal(travEsc.status, 403);

    // POST rejected with 405
    const postRes = await httpRequest({
      port,
      hostHeader: privArt.manifest.originHost,
      method: "POST",
      reqPath: "/",
      headers: { Cookie: cookiePair }
    });
    assert.equal(postRes.status, 405);

    // Revocation immediately turns active session into 410 Gone
    revokeVersionedArtifact(store, "casey-private", "q4-numbers", 1);
    const afterRevoke = await httpRequest({
      port,
      hostHeader: privArt.manifest.originHost,
      reqPath: "/",
      headers: { Cookie: cookiePair }
    });
    assert.equal(afterRevoke.status, 410);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CLI keygen, pack --json, and revoke-v2 --json work end-to-end", () => {
  const tmp = makeTempDir();
  const bin = path.resolve("bin/aart.mjs");
  const keysDir = path.join(tmp, "keys");
  const src = path.join(tmp, "src");
  const store = path.join(tmp, "store");
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, "index.html"), "<!doctype html><h1>CLI Test</h1>");

  const kg = spawnSync(process.execPath, [bin, "keygen", "--out-dir", keysDir, "--json"], { encoding: "utf8" });
  assert.equal(kg.status, 0, kg.stderr);
  const kgOut = JSON.parse(kg.stdout);
  assert.equal(kgOut.ok, true);
  assert.ok(fs.existsSync(kgOut.privateKeyPath));
  assert.ok(fs.existsSync(kgOut.publicKeyPath));
  assert.equal(fs.statSync(kgOut.privateKeyPath).mode & 0o777, 0o600);
  const before = [kgOut.privateKeyPath, kgOut.publicKeyPath].map((file) => fs.readFileSync(file));
  const retry = () => spawnSync(process.execPath, [bin, "keygen", "--out-dir", keysDir], { encoding: "utf8" });
  assert.equal(retry().status, 1);
  assert.deepEqual([kgOut.privateKeyPath, kgOut.publicKeyPath].map((file) => fs.readFileSync(file)), before);
  fs.unlinkSync(kgOut.privateKeyPath);
  assert.equal(retry().status, 1);
  assert.equal(fs.existsSync(kgOut.privateKeyPath), false);
  assert.deepEqual(fs.readFileSync(kgOut.publicKeyPath), before[1]);

  const pk = spawnSync(
    process.execPath,
    [
      bin,
      "pack",
      src,
      "--store",
      store,
      "--partition",
      "blt-ops",
      "--slug",
      "cli-demo",
      "--initiative",
      "BLT",
      "--mode",
      "private",
      "--json"
    ],
    { encoding: "utf8" }
  );
  assert.equal(pk.status, 0, pk.stderr);
  const receipt = JSON.parse(pk.stdout);
  assert.equal(receipt.partition, "blt-ops");
  assert.equal(receipt.initiative, "BLT");
  assert.equal(receipt.slug, "cli-demo");
  assert.equal(receipt.versionNum, 1);
  assert.match(receipt.sha256, /^[a-f0-9]{64}$/);

  const rv = spawnSync(
    process.execPath,
    [bin, "revoke-v2", "--store", store, "--partition", "blt-ops", "--slug", "cli-demo", "--version", "1", "--json"],
    { encoding: "utf8" }
  );
  assert.equal(rv.status, 0, rv.stderr);
  const rvOut = JSON.parse(rv.stdout);
  assert.equal(rvOut.ok, true);
  assert.ok(rvOut.revokedAt);

  fs.rmSync(tmp, { recursive: true, force: true });
});

function packFixture(t) {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const sourceDir = path.join(tmp, "source");
  const storeRoot = path.join(tmp, "store");
  fs.mkdirSync(sourceDir);
  fs.writeFileSync(path.join(sourceDir, "index.html"), '<script src="https://cdn.invalid/a.js"></script>');
  const partition = "ops";
  const slug = "artifact";
  const slugRoot = path.join(storeRoot, "blobs", partition, slug);
  const pack = (options = {}) => packVersionedArtifact({ sourceDir, storeRoot, partition, slug, ...options });
  return { tmp, sourceDir, storeRoot, partition, slug, slugRoot, pack };
}

test("staging keeps in-progress and failed packs invisible and an explicit race preserves the winner", async (t) => {
  const { sourceDir, storeRoot, partition, slug, slugRoot, pack } = packFixture(t);
  const hostFile = path.join(storeRoot, "hosts", `${artifactOriginHost(partition, slug, 1)}.json`);
  await assert.rejects(pack({ vendor: true, fetchImpl: async () => ({ ok: false, status: 404 }) }), /Failed to vendor/);
  assert.deepEqual(fs.readdirSync(slugRoot), []);
  assert.equal(fs.existsSync(hostFile), false);

  let finishFetch;
  const fetching = new Promise((resolve) => { finishFetch = resolve; });
  const pending = pack({ versionNum: 1, vendor: true, fetchImpl: () => fetching });
  assert.equal(fs.existsSync(path.join(slugRoot, "v1")), false);
  assert.equal(fs.existsSync(hostFile), false);
  fs.writeFileSync(path.join(sourceDir, "index.html"), "<h1>Winner</h1>");
  const winner = await pack({ versionNum: 1, accessMode: "public" });
  finishFetch({ ok: true, arrayBuffer: async () => Buffer.from("window.a = 1;") });
  await assert.rejects(pending, /Immutable version already exists/);
  assert.deepEqual(fs.readdirSync(slugRoot).sort(), ["latest.json", "v1"]);
  assert.equal(fs.readFileSync(path.join(winner.versionDir, "files", "index.html"), "utf8"), "<h1>Winner</h1>");
  assert.equal(JSON.parse(fs.readFileSync(path.join(winner.versionDir, "manifest.json"))).accessMode, "public");
});

test("automatic numbering uses the highest committed bundle and index collisions leave no partial version", async (t) => {
  const { storeRoot, partition, slug, slugRoot, pack } = packFixture(t);
  await pack({ versionNum: 8 });
  await pack({ versionNum: 3 });
  const latestFile = path.join(slugRoot, "latest.json");
  assert.equal(JSON.parse(fs.readFileSync(latestFile)).versionNum, 8);
  fs.writeFileSync(latestFile, '{"versionNum":3}');
  const hostFile = path.join(storeRoot, "hosts", `${artifactOriginHost(partition, slug, 9)}.json`);
  fs.writeFileSync(hostFile, "existing");
  await assert.rejects(pack(), { code: "EEXIST" });
  assert.equal(fs.readFileSync(hostFile, "utf8"), "existing");
  assert.equal(fs.readFileSync(latestFile, "utf8"), '{"versionNum":3}');
  assert.deepEqual(fs.readdirSync(slugRoot).sort(), ["latest.json", "v3", "v8"]);
  fs.unlinkSync(hostFile);
  assert.equal((await pack()).manifest.versionNum, 9);
  assert.equal(JSON.parse(fs.readFileSync(latestFile)).versionNum, 9);
});

test("pack rejects source-contained stores, including store paths reached via symlinks", async (t) => {
  const { tmp, sourceDir, storeRoot, pack } = packFixture(t);
  const alias = path.join(tmp, "alias");
  fs.symlinkSync(sourceDir, alias);
  for (const dir of [sourceDir, path.join(sourceDir, "new"), alias, path.join(alias, "new")]) {
    await assert.rejects(pack({ storeRoot: dir }), /outside the source directory/);
  }
  fs.mkdirSync(storeRoot);
  fs.symlinkSync(sourceDir, path.join(storeRoot, "blobs"));
  await assert.rejects(pack(), /symlinks/);
  assert.deepEqual(fs.readdirSync(sourceDir), ["index.html"]);
});

test("v2 inputs reject invalid numeric values, unsupported modes and malformed flags", async (t) => {
  const { tmp, sourceDir, storeRoot, partition, slug, pack } = packFixture(t);
  const pair = generateEd25519Keypair();
  const claims = { partition, slug, versionNum: 1 };
  for (const value of [0, -1, Infinity, NaN, true, "1"]) {
    await assert.rejects(pack({ ttlDays: value }), /ttlDays/);
    await assert.rejects(pack({ versionNum: value }), /versionNum/);
    assert.throws(() => mintViewerTicket(pair.privateKey, { ...claims, ttlSeconds: value }), /TTL/);
    assert.throws(() => mintViewerTicket(pair.privateKey, { ...claims, versionNum: value }), /versionNum/);
  }
  for (const value of [1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(pack({ versionNum: value }), /versionNum/);
    assert.throws(() => revokeVersionedArtifact(storeRoot, partition, slug, value), /versionNum/);
    assert.throws(() => mintViewerTicket(pair.privateKey, { ...claims, versionNum: value }), /versionNum/);
  }
  await assert.rejects(pack({ accessMode: "capability_link" }), /accessMode/);

  const cli = (...args) => spawnSync(process.execPath, [path.resolve("bin/aart.mjs"), ...args], {
    encoding: "utf8"
  });
  const base = ["--store", storeRoot, "--partition", partition, "--slug", slug];
  for (const args of [
    ["--version"], ["--version=0"], ["--version=9007199254740992"], ["--version=1=2"], ["--version=1.0000000000000001"],
    ["--ttl"], ["--ttl="], ["--ttl=1e999"], ["--vendor=false"], ["--mode=public", "--mode=private"],
    ["--mod=public"], ["--mode=capability_link"]
  ]) {
    assert.equal(cli("pack", sourceDir, ...base, ...args).status, 1, args.join(" "));
  }
  assert.equal(cli("revoke-v2", ...base, "--version").status, 1);
  assert.equal(cli("keygen", "--out-dir").stdout, "");
  assert.equal(fs.existsSync(storeRoot), false);

  const pubKeyFile = path.join(tmp, "ticket.pub");
  const secretFile = path.join(tmp, "secret");
  fs.writeFileSync(pubKeyFile, pair.publicKey);
  const serve = ["serve", "--store", storeRoot, "--public-key", pubKeyFile, "--port=0"];
  for (const size of [0, 31, 32, 64]) {
    const cookieSecret = Buffer.alloc(size);
    assert.throws(() => createGatewayHandler({ storeRoot, cookieSecret }), /32 bytes/);
    fs.writeFileSync(secretFile, cookieSecret);
    assert.match(cli(...serve, "--cookie-secret-file", secretFile).stderr, /32 bytes/);
  }
  assert.match(cli(...serve, "--cookie-ttl=0").stderr, /TTL/);
  assert.equal(cli(...serve, "--cookie-ttl").status, 1);
  assert.throws(() => createGatewayHandler({ storeRoot, cookieTtlSeconds: Infinity }), /TTL/);
});

test("one-second tickets expire after one second", () => {
  const pair = generateEd25519Keypair();
  const claims = { partition: "ops", slug: "one", versionNum: 1, ttlSeconds: 1 };
  const token = mintViewerTicket(pair.privateKey, claims, 100);
  assert.equal(verifyViewerTicket(pair.publicKey, token, claims, 100).exp, 101);
  assert.throws(() => verifyViewerTicket(pair.publicKey, token, claims, 101), /expired/);
});

test("a killed publisher releases the directory and a retry finishes both indexes", async t => {
  const { pack, slugRoot, storeRoot } = packFixture(t);
  const { manifest: { versionNum, originHost } } = await pack();
  const route = path.join(storeRoot, "hosts", originHost + ".json");
  const latest = path.join(slugRoot, "latest.json");
  fs.unlinkSync(route);
  fs.unlinkSync(latest);
  const interrupted = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { spawnSync } from "node:child_process";
    const fd = fs.openSync(".", "r");
    if (spawnSync("flock", ["-n","3"], {stdio:["ignore","ignore","ignore",fd]}).status) process.exit(1);
    fs.writeFileSync(".pending.json", process.argv[1]);
    process.kill(process.pid, "SIGKILL");
  `, JSON.stringify({ versionNum, originHost })], {cwd:slugRoot});
  assert.equal(interrupted.signal, "SIGKILL");
  await assert.rejects(pack({ versionNum }), /Immutable version/);
  assert.equal(JSON.parse(fs.readFileSync(route)).versionNum, 1);
  assert.equal(JSON.parse(fs.readFileSync(latest)).versionNum, 1);
  assert.equal((await pack()).manifest.versionNum, 2);
});
