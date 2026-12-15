# AART

AART is an agent skill and CLI for publishing static HTML artifacts to unguessable Cloudflare R2 URLs so humans can review them from any device. One configured repository can publish many independent artifact directories; every publish creates its own unguessable share token and URL.

The MVP uses a public R2 bucket with a custom domain. It does not use a Worker, login wall, or artifact index. URLs are capability links: anyone with the URL can view the artifact, but the token is generated with cryptographic randomness and should not be guessable.

## Install The Skill

Project install for Codex:

```bash
npx skills add BLTGV/aart --skill aart --agent codex -y
```

Global install:

```bash
npx skills add BLTGV/aart --skill aart --agent codex -g -y
```

## Configure Publishing

The AART CLI is not published to npm yet. Run it directly from GitHub with `npx github:BLTGV/aart`, or install it globally from GitHub with `npm install -g github:BLTGV/aart` and use `aart`.

Authenticate Wrangler first:

```bash
npx wrangler login
```

Then configure AART in your project:

```bash
npx github:BLTGV/aart setup --bucket aart --base-url https://aart.example.com
```

This writes `.aart/config.json`. It should be committed. This file is project publishing configuration only, not artifact state; publishing one artifact or many artifacts does not update it. Do not put secrets in that file.

To set publishing defaults for your user account, add `--user`:

```bash
npx github:BLTGV/aart setup --user --bucket aart --base-url https://aart.example.com
```

This writes `~/.config/aart/config.json` by default, or `$XDG_CONFIG_HOME/aart/config.json` when `XDG_CONFIG_HOME` is set. User config applies when a project has no `.aart/config.json`. If both exist, AART merges them with project config overriding user config field by field. Do not commit user config.

For CI or headless environments, use Cloudflare environment variables:

```bash
CLOUDFLARE_ACCOUNT_ID=...
CLOUDFLARE_API_TOKEN=...
```

## Check Setup

```bash
npx github:BLTGV/aart doctor
```

`doctor` checks Wrangler, authentication, config, the R2 bucket, and public read access by uploading and fetching a temporary health object.

## Publish

Create an artifact directory with `index.html`:

```bash
artifact/
  index.html
  assets/
```

Validate and publish:

```bash
npx github:BLTGV/aart validate ./artifact
npx github:BLTGV/aart publish ./artifact
```

You can repeat this for any number of task-specific artifact directories from the same repository. Each publish is independent and returns a distinct capability URL; AART does not keep a repo-level artifact registry or public index.

By default, AART only prints the published URL. To keep a project-local history of published share links, use `--save`:

```bash
npx github:BLTGV/aart publish ./artifact --save
```

This appends a record to `.aart/shares.json` with the URL, token, artifact directory, publish time, bucket, prefix, and manifest key. `.aart/config.json` remains publishing configuration only. Saved URLs are still capability links, so only commit `.aart/shares.json` when everyone with repository access should be able to open those artifacts.

AART uploads to:

```text
shares/{unguessable-token}
shares/{unguessable-token}/
shares/{unguessable-token}/index.html
shares/{unguessable-token}/assets/...
shares/{unguessable-token}/manifest.json
```

The command returns a URL like:

```text
https://aart.example.com/shares/{unguessable-token}/
```

The trailing slash is canonical because it keeps relative asset URLs simple. AART also publishes a compatibility object at `shares/{unguessable-token}` so clients that strip the trailing slash, such as chat apps, still render the artifact instead of getting a 404.

## Update In Place

To replace an existing share without changing its URL, update it with the previous share URL or token:

```bash
npx github:BLTGV/aart update https://aart.example.com/shares/{token}/ ./artifact
```

`update` reuses the existing token, uploads the new artifact to the same prefix, writes a new manifest, and deletes objects from the previous manifest that are no longer present. This is the preferred command when iterating on a review link.

Add `--save` to append the update to `.aart/shares.json`.

## Revoke

```bash
npx github:BLTGV/aart revoke https://aart.example.com/shares/{token}/
```

Revocation deletes the objects listed in `manifest.json`. It does not prevent access to already downloaded copies.

Revocation targets one share token at a time. Other artifacts published from the same repository and `.aart/config.json` are unaffected.

## Cloudflare Notes

- Use a custom R2 domain for normal use.
- Keep `r2.dev` for testing only.
- AART passes `--remote` to Wrangler `r2 object get`, `put`, and `delete` so artifact object operations target the real R2 bucket.
- AART uploads `robots.txt` with `Disallow: /`.
- AART injects `<meta name="robots" content="noindex,nofollow">` into uploaded HTML if missing.
- Unguessable URLs are easy sharing, not authentication.

## Versioned Private Artifacts & Gateway (v2, additive)

All v1 R2 commands (`setup`, `doctor`, `validate`, `publish`, `update`, `revoke`) remain unchanged. V2 adds immutable versions and authenticated per-artifact origins.

Run these commands from the AART checkout on Linux with util-linux `flock` and a local filesystem. The next pack finishes any interrupted publication before allocating a version. Use a dedicated content domain on a different registrable domain from your application and SSO. Configure wildcard DNS and HTTPS for the content domain, and forward requests to the loopback gateway with the original Host header. Restrict access to the store and keep key material outside both the store and the artifact source. Configure the proxy and any upstream logging or monitoring to omit query strings for `/_aart/enter`.

```bash
# Create a signing pair in an operator-only directory.
umask 077
mkdir -p ./keys
aart keygen --out-dir ./keys

# Pack an immutable bundle and retain its receipt for the signer.
aart pack ./artifact \
  --store /srv/aart-store \
  --partition recon-internal \
  --slug q2-margin-brief \
  --mode private \
  --content-domain aart.bzdr.dev \
  --json > receipt.json

# Give the gateway only the public key. By default it generates a fresh
# cookie secret on startup. To retain sessions across restarts, supply
# --cookie-secret-file with a protected file containing 32 cryptographically random bytes.
aart serve --store /srv/aart-store --public-key ./keys/aart-ticket.pub \
  --host 127.0.0.1 --port 8250
```

After authorizing the viewer, run the following in a second terminal from the checkout. Set `viewer` to that viewer's identifier. The example pipes the signed URL to the Wayland clipboard without printing it or passing it as a command-line argument. Disable clipboard history before running it.

```bash
node --input-type=module <<'JS' | wl-copy
import fs from "node:fs";
import { mintViewerTicket } from "./lib/ticket.mjs";

const { gatewayUri, partition, slug, versionNum } =
  JSON.parse(fs.readFileSync("./receipt.json", "utf8"));
const key = fs.readFileSync("./keys/aart-ticket.key", "utf8");
const url = new URL("/_aart/enter", gatewayUri);
url.searchParams.set("ticket", mintViewerTicket(key, {
  partition, slug, versionNum, viewer: "approved-viewer", ttlSeconds: 120
}));
process.stdout.write(url.href);
JS
```

For your own access, paste the URL into a private browser window and open it over HTTPS. For another approved viewer, deliver the URL through a private channel that suppresses link previews, and have them open it before it expires. Clear the clipboard with `wl-copy --clear`. The URL is a reusable bearer credential until its ticket expires. Keep it out of the receipt, shell history, shared logs, and issue trackers.

The gateway verifies the ticket signature, expiry, partition, slug, and version, then sets a host-only, Secure, HttpOnly cookie and redirects to `/`. The cookie expires independently of the ticket. Every v2 artifact mode except `public` requires a session. V2 packing supports `private`, `grant`, and `public`.

Revoke the entire version, including active sessions, using its receipt's partition, slug, and version. The gateway returns HTTP 410 on subsequent requests.

```bash
aart revoke-v2 --store /srv/aart-store --partition recon-internal --slug q2-margin-brief --version 1
```

Each version has its own origin for browser storage and cookies. Artifact responses use `Cache-Control: no-store`. The CSP restricts network APIs governed by `connect-src` to the artifact origin, restricts subresources by type, and blocks worker creation, form submissions, object embedding, and framing of the artifact. It still permits top-level navigation, so treat artifact code as trusted. `X-Robots-Tag: noindex, noarchive` asks crawlers to exclude the responses. Use `--vendor` for supported external CDN script and stylesheet URLs.
