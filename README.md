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

All v1 R2 commands (`setup`, `doctor`, `validate`, `publish`, `update`, `revoke`) remain unchanged. For sensitive or iterated artifacts that need immutable versions, offline asset vendoring, and authenticated per-artifact origins (such as `*.aart.bzdr.dev`, kept disjoint from your app/SSO apex domain), AART also includes additive v2 commands:

```bash
# 1. Generate an Ed25519 keypair for short-lived viewer tickets
aart keygen --out-dir ./keys

# 2. Pack an immutable versioned bundle (v1, v2, ...) and emit a receipt for `work artifact --file -`
aart pack ./artifact \
  --store /srv/aart-store \
  --partition recon-internal \
  --slug q2-margin-brief \
  --mode private \
  --vendor \
  --content-domain aart.bzdr.dev \
  --json

# 3. Serve private artifacts with per-artifact origins, host-only cookies, and airgapped CSP
aart serve --store /srv/aart-store --public-key ./keys/aart-ticket.pub --host 127.0.0.1 --port 8250

# 4. Revoke a specific version immediately (gateway responds 410 Gone)
aart revoke-v2 --store /srv/aart-store --partition recon-internal --slug q2-margin-brief --version 1
```

Security guarantees of the v2 gateway:
- **Disjoint per-artifact origins:** each `(partition, slug, vN)` maps to its own deterministic subdomain `<sha256[:20]>.<content-domain>`, isolating browser storage and cookies between artifacts and away from your main application domain.
- **Short-lived Ed25519 viewer tickets:** `/_aart/enter?ticket=...` verifies signature, expiry, partition, slug, and version, then sets a host-only `HttpOnly` cookie (`__Host-aart_v` over HTTPS) and `302` redirects to `/` with `Referrer-Policy: no-referrer`.
- **Airgapped CSP:** responses enforce `connect-src 'self'`, `form-action 'none'`, `frame-ancestors 'none'`, `object-src 'none'`, and `X-Robots-Tag: noindex, noarchive`. Use `--vendor` during `aart pack` to localize external CDN `<script>`/`<link>` tags before packing.
