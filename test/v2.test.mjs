import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startGatewayServer } from "../lib/gateway.mjs";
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

test("v2 gateway enforces per-artifact tickets, host-only cookies, airgapped CSP, 405, and 410 revocation", async () => {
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

    // Public artifact renders without cookie and carries airgapped CSP
    const pubRes = await httpRequest({ port, hostHeader: pubArt.manifest.originHost, reqPath: "/" });
    assert.equal(pubRes.status, 200);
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
      headers: { Cookie: cookiePair }
    });
    assert.equal(okGet.status, 200);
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
