# 🛟 Git LFSaver

<!-- badges -->

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/license/mit)
[![CI](https://github.com/kitschpatrol/git-lfsaver/actions/workflows/ci.yml/badge.svg)](https://github.com/kitschpatrol/git-lfsaver/actions/workflows/ci.yml)

<!-- /badges -->

<!-- short-description -->

**Serverless Git LFS server for Cloudflare Workers + R2 with seamless GitHub auth.**

<!-- /short-description -->

## Overview

This project implements the [Git LFS batch API](https://github.com/git-lfs/git-lfs/blob/main/docs/api/batch.md) as a Cloudflare Worker backed by R2 (or any S3-compatible) storage.

It's designed primarily for use with projects hosted on GitHub, and transparently adopts GitHub's authentication and repository access policies as its own.

My objective was to create something that basically _feels like_ using GitHub's built-in LFS support, without the cost and opacity that comes with it.

Since access control is delegated to GitHub, adding LFS to a repo doesn't require any additional configuration on the LFS server. You just add a `.lfsconfig` file pointing to your hosted worker, e.g. `https://lfs.example.com/<repo-owner>/<repo-name>`.

A separate keypair-based authentication model is also available as an escape hatch for repositories hosted elsewhere or to accommodate future migration off of GitHub.

For ease of integration with GitHub Actions workflows, a [`kitschpatrol/github-action-checkout-git-lfsaver`](https://github.com/kitschpatrol/github-action-checkout-git-lfsaver) is available as a drop-in replacement for `actions/checkout` in any workflows requiring access to smudged LFS assets.

## Getting started

### Cloudflare setup

Do this once to host LFS files for as many repositories as you'd like. We'll assume you have the [`git`](https://git-scm.com/install/), [`pnpm`](https://pnpm.io/), [`gh`](https://cli.github.com/) and [`cf`](https://developers.cloudflare.com/cf/get-started/) CLI tools on your path, and that `cf` is signed in to your Cloudflare account (`cf auth login`).

1. Create an R2 bucket to store your LFS data, e.g. `example-lfs`:

   ```sh
   cf r2 buckets create --name example-lfs
   ```

2. Create a **read/write** account API token for the bucket:

   _This token signs upload URLs._

   1. Open the [Cloudflare dashboard](https://dash.cloudflare.com/?to=/:account/r2/api-tokens) and create an "Account API token"
   2. Token name: e.g. `R2 Example LFS Read Write Token`
   3. Permissions: Object Read & Write
   4. Specify Buckets: apply to `example-lfs` only

3. Create a **read-only** account API token for the bucket:

   _This token signs download URLs and is used for existence checks._

   1. Open the [Cloudflare dashboard](https://dash.cloudflare.com/?to=/:account/r2/api-tokens) and create an "Account API token"
   2. Token name: e.g. `R2 Example LFS Read Token`
   3. Permissions: Object Read
   4. Specify Buckets: apply to `example-lfs` only

4. Fork this repo and clone your fork:

   ```sh
   gh repo fork kitschpatrol/git-lfsaver --clone
   ```

   A fork is recommended over a plain clone because deployment configuration is committed to the repository, so your setup edits in the next step become commits you carry — see [Updating the server](#updating-the-server).

5. Configure `cloudflare.config.ts` in the cloned repository root:

   - `GITHUB_ALLOWED_OWNERS`: array of GitHub users or orgs whose repositories may use the server. An empty array rejects everyone.
   - `domains`: your custom domain, e.g. `lfs.example.com`.
   - Optionally adjust `EXPIRY` (presigned URL lifetime in seconds) and `MAX_UPLOAD_FILE_SIZE` (bytes, capped by [R2's single-PUT limit](https://developers.cloudflare.com/r2/platform/limits/)).
   - `ENFORCE_MIME` is `true` by default, so requests must send the Git LFS media type (`application/vnd.git-lfs+json`) in their `Accept` and `Content-Type` headers. The official client always does. Set it to `false` only if you use a client that doesn't.

6. Provide the bucket URL and credentials as Worker secrets in a `.env`:

   ```ini
   S3_BUCKET_URL = https://example-lfs.<account-id>.r2.cloudflarestorage.com
   S3_READ_KEY_ID = <read-only key id>
   S3_READ_SECRET_KEY = <read-only secret>
   S3_READ_WRITE_KEY_ID = <read/write key id>
   S3_READ_WRITE_SECRET_KEY = <read/write secret>
   ```

   The checked-in `.template.env` can generate this from 1Password via `pnpm run init` (`op inject`) — point its `op://` references at your own vault items. The generated `.env` file is gitignored.

   `S3_BUCKET_URL` is the full HTTP(S) URL of the bucket's S3 API root; the Worker appends the object key. `cloudflare.config.ts` declares these five secrets, so `cf deploy` fails if one is missing from both `.env` and the deployed Worker.

7. Deploy:

   ```sh
   pnpm run deploy
   ```

   The deployed worker reports version info at `https://lfs.example.com/version.json`.

8. Protect:

   Optionally add a [Cloudflare rate-limiting rule](https://developers.cloudflare.com/waf/rate-limiting-rules/) to block heavy traffic on the LFS hostname to blunt credential stuffing and abuse.

### Global Git setup

Do this once on your dev machine:

1. Install the Git LFS client if you haven't already (e.g. `brew install git-lfs`), then initialize it once:

   ```sh
   git lfs install
   ```

2. Set up authentication:

   ```sh
   git config --global credential.https://lfs.example.com.helper '!f() { echo username=gh; echo password=$(gh auth token); };f'
   ```

   Pulling your GitHub token from the `gh` CLI tool is recommended as the easiest "set and forget" credential configuration, but there are [other ways to authenticate](#authentication-strategies).

   Nothing is stored for the LFS host itself: Git runs this helper each time the server asks for credentials (typically once per pull or push), fetching the token from `gh` on demand. The token lives wherever `gh` already keeps your login — the system keychain on macOS — so rotating or revoking it through `gh auth` requires no reconfiguration here. You can also set this config locally per-repo if you prefer.

### Git repository setup

Do this once for each repo you'd like to use your new LFS server in on your development machine.

These steps assume the repo is hosted on GitHub and has a GitHub remote configured — the `gh` command below reads the owner and repo name from that remote. For repos hosted elsewhere, see [Repos not on GitHub](#repos-not-on-github-self-issued-tokens).

1. Create a `.lfsconfig` file in the root of your repo, letting `gh` fill in the owner and repo name from the current repo's GitHub remote:

   ```sh
   git config --file .lfsconfig lfs.url "https://lfs.example.com/$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
   ```

   This writes the committed config file:

   ```ini
   [lfs]
     url = https://lfs.example.com/<repo-owner>/<repo-name>
   ```

   No `locksverify` setting is needed — the server signals that locking is unsupported and clients disable it automatically.

2. Make sure Git has a credential for the LFS host, as configured in [Global Git setup](#global-git-setup) — or any of the [other authentication strategies](#authentication-strategies). To scope the helper to a single repo instead of every clone on the machine, drop the `--global` flag. It can't go in the committed `.lfsconfig`: Git's credential machinery doesn't read that file, deliberately, since a committed shell helper would let any cloned repo execute code.

3. Track some files and push:

   ```sh
   git lfs track "*.bin"
   git add .
   git commit -m "Add Git LFS"
   git push
   ```

4. Verify that large files are being tracked:

   ```sh
   git lfs ls-files
   ```

### CI setup (GitHub Actions)

If your actions don't need access to smudged LFS assets, then the typical `actions/checkout` action will continue to work just fine in your workflows. (Just don't set the `lfs: true` option.)

If you _do_ need access to the LFS assets, then you'll want to use [`kitschpatrol/github-action-checkout-git-lfsaver`](https://github.com/kitschpatrol/github-action-checkout-git-lfsaver) as a drop-in replacement for `actions/checkout`.

```yaml
permissions:
  contents: read
  id-token: write

steps:
  - uses: kitschpatrol/github-action-checkout-git-lfsaver@v1

  # Any other steps you'd like that need access to LFS assets...
```

By default, authentication is handled via an OIDC token. No secrets are stored, and fork PRs can't obtain the token. See the [action's readme](https://github.com/kitschpatrol/github-action-checkout-git-lfsaver) for more details on configuration and authentication.

### Updating the server

Deployment configuration is committed rather than kept aside: `cloudflare.config.ts` holds your domain and vars. Secrets stay in the gitignored `.env`. Working from a fork keeps your configuration as commits while letting you pull improvements from upstream:

```sh
git fetch upstream
git merge upstream/main
pnpm run deploy
```

(`gh repo fork --clone` sets up the `upstream` remote for you.) Merge conflicts, if any, are confined to your configuration edits. The Worker's types are generated from `cloudflare.config.ts` into the gitignored `.cloudflare/` directory, so they never conflict.

## Authentication strategies

The worker accepts four kinds of credential, all sent through Git's standard Basic auth machinery (except OIDC in CI, which is wired up for you by the checkout action). Pick per person and per context — they coexist on the same server. Public GitHub repos additionally allow [anonymous downloads](#what-if-my-repo-is-public) with no credential at all.

### GitHub `gh` token

The recommended strategy for people working on GitHub-hosted repos. The credential helper from [Global Git setup](#global-git-setup) forwards your existing [GitHub CLI](https://cli.github.com/) login on demand — nothing new to create, store, or rotate. Revoking the login through `gh auth` cuts off new transfers within the worker's five-minute authorization cache, though transfer URLs issued before revocation stay valid until they expire (`EXPIRY`, 15 minutes by default). Download and upload permission mirror your pull and push permission on the GitHub repository named in the URL. One caveat: the `gh` OAuth token is scope-based, so it carries access to _all_ your repositories — it can't be narrowed to just one. That's a fine trade when you're forwarding it to a server you operate yourself; collaborators using an LFS server someone else runs should prefer a [fine-grained access token](#github-access-tokens) scoped to just the repo in question.

### GitHub access tokens

A [personal access token](https://github.com/settings/tokens) works anywhere the `gh` token does, without requiring the CLI: configure a stored credential helper (`git config --global credential.helper osxkeychain` on macOS), then enter your GitHub username and the token when prompted on first transfer. Fine-grained tokens are the only GitHub credential that can be scoped to a single repository.

Token caveats: a classic token needs the `repo` scope to see private repositories at all — without it the server responds 404, not 403. Fine-grained tokens grant more than they appear to: GitHub reports your _role_ on the repository rather than the token's restricted permissions, so any fine-grained token that can read a repo's metadata carries your full LFS access — scoping a token to read-only does not make LFS read-only.

### GitHub Actions OIDC

For CI only, and download-only by design. The workflow requests a short-lived OIDC token from GitHub Actions, which the worker verifies against GitHub's public keys — no stored secrets, and fork PRs can't obtain the token. The token's audience must equal the LFS server's hostname, and its cryptographically verified `repository` claim must match the repo in the URL. The [checkout action](https://github.com/kitschpatrol/github-action-checkout-git-lfsaver) handles all of this.

### Self-issued tokens

The escape hatch when GitHub isn't in the picture: signed Ed25519 JWTs minted by the server operator and verified against a public key you configure, with no external calls at all. They serve two purposes — access to [repositories not hosted on GitHub](#repos-not-on-github-self-issued-tokens), and [explicit grants](#sharing-a-github-backed-repo-without-a-github-account) into a GitHub-backed repo's storage for collaborators without GitHub accounts. The token is used exactly like an access token (the Basic auth password); revocation is by expiry or key rotation only.

## Advanced configuration

### URL scheme

The path segments before `/objects/batch` identify the repository, and the segment count selects the provider:

- `/<repo-name>` — a [self-issued](#repos-not-on-github-self-issued-tokens) (non-GitHub) repo
- `/<owner>/<repo>` — a GitHub repo (the default provider)
- `/<host>/<owner>/<repo>` — explicit provider host; `/github.com/<owner>/<repo>` is an alias for the two-segment form, and other forge hosts (`bitbucket.org/…`, `gitlab.com/…`) are reserved for possible future support

Storage in the bucket is namespaced the same way: `github.com/<repo-id>/<oid>` for GitHub repos (keyed by the immutable numeric ID, so renames never move data) and `self/<repo-name>/<oid>` for self-issued repos.

### Repos not on GitHub (self-issued tokens)

If a repository isn't hosted on GitHub — a bare repo on your own server, a mirror, a local-only project — there's no forge API to delegate authorization to. Instead, whoever operates the LFS server mints signed tokens and hands them out. The worker verifies them against a public key with no external calls and no user database; the private key never leaves the operator's machine.

The `pnpm run token` commands below run in your clone of this repository (the same one you deploy the worker from), not in the repo that uses LFS.

Self-issued repos are addressed by a bare single-segment name — `https://lfs.example.com/<repo-name>` — with no owner. The path shape selects the credential type: single-segment URLs accept only self-issued tokens, while owner-qualified `/<owner>/<repo>` URLs accept GitHub credentials — or a self-issued token carrying an [explicit grant](#sharing-a-github-backed-repo-without-a-github-account). Because the token itself is the authorization, `GITHUB_ALLOWED_OWNERS` plays no part for single-segment repos.

**One-time server setup:**

1. Generate a signing key pair:

   ```sh
   pnpm run token generate-key
   ```

   The private key is written to `token-signing-key.json` (gitignored). Copy the printed public key into `SELF_ISSUED_TOKEN_PUBLIC_KEY` in `cloudflare.config.ts` and redeploy with `pnpm run deploy`. Leaving the variable empty keeps self-issued tokens disabled.

**Per person (or machine), by the operator:**

2. Mint a token — no redeploy needed, the deployed worker accepts it immediately:

   ```sh
   pnpm run token mint --repo example-repo --host lfs.example.com --pull --push --expiry 90d --subject alice
   ```

   The `--host` value becomes the token's audience and must match the LFS server's hostname exactly. Grant `--pull`, `--push`, or both; `--subject` is an optional label recorded in the token. Send the printed token to its holder over a reasonable channel — it's a bearer credential.

**In the repo that uses LFS, by the token holder:**

3. Point the repo's `.lfsconfig` at the server, using the single-segment URL whose name matches the token's `--repo` value:

   ```ini
   [lfs]
   url = https://lfs.example.com/example-repo
   ```

4. Give Git the token as the Basic auth password for the LFS host, exactly like a personal access token — for example with the keychain helper (`git config --global credential.helper osxkeychain`), entering any username and the token when prompted.

### Sharing a GitHub-backed repo without a GitHub account

Normally a GitHub-hosted repo's LFS objects require GitHub credentials. To hand access to someone outside GitHub entirely, mint an explicit grant by passing the owner-qualified `--repo` path — the repo's immutable numeric ID is resolved from the GitHub API at mint time (private repos need a `gh` login or `GITHUB_TOKEN`):

```sh
pnpm run token mint --repo example-owner/example-repo --host lfs.example.com --pull --expiry 30d --subject contractor
```

The holder uses the repo's normal `.lfsconfig` (the same owner-qualified URL as everyone else) with the token as their password. Understand what this trades away: the grant bypasses GitHub's permission model, so removing someone from the GitHub repo does **not** revoke their token — only expiry or key rotation does. Keep these expiries short.

### Self-issued token caveats

- **Revocation is by expiry or key rotation.** There's no per-token revocation list — keep expiries short-ish, and rerun `generate-key` (after moving the old key file aside) to invalidate every outstanding token at once.
- **Renames move storage.** Objects are stored under a prefix derived from the repo name (`self/<repo-name>`), so renaming a repo orphans its objects until they're re-uploaded or copied to the new prefix in the bucket. GitHub-backed repos don't have this caveat because they're keyed by GitHub's immutable repo ID.
- **The public key is not a secret**, but `token-signing-key.json` is — anyone holding it can mint tokens for any self-issued repo, and explicit grants into any GitHub-backed repo's storage. Guard it accordingly.

### Alternate storage providers

Storage speaks plain SigV4, so any S3-compatible provider that supports presigned URLs should work by pointing `S3_BUCKET_URL` at the bucket — though only R2 is tested. Both virtual-hosted-style (`https://<bucket>.<endpoint>`) and path-style (`https://<endpoint>/<bucket>`) URLs work, since the Worker only appends the object key. The signing region is inferred from R2, AWS, and Backblaze B2 hostnames and otherwise defaults to `us-east-1`, so a provider that needs a different one would need a small change. Note that upload integrity enforcement depends on the provider validating the signed `x-amz-checksum-sha256` header, as R2 does — on providers that ignore it, uploads are still held to their exact declared size but not hash-pinned, and since there is [no separate verification step](#limits), a corrupted upload would only be caught when a client downloads the object and checks its hash. Pushing again would not repair it, because the Worker skips uploads of objects already stored at the expected size, so the corrupted object has to be deleted from the bucket first.

## Limits

- Uploads up to `MAX_UPLOAD_FILE_SIZE` (default just under 5 GB, R2's single-PUT ceiling). Multipart uploads for larger objects are not supported.
- Batches up to 100 objects (the git-lfs client default). Each object costs one subrequest, and the [Workers free plan](https://developers.cloudflare.com/workers/platform/limits/#subrequests) allows only 50 per request, so a full batch fails there. Either use the paid plan, or have everyone who uses the server run `git config --global lfs.transfer.batchSize 40`. Git LFS ignores this setting in `.lfsconfig`, so it can't be committed to the repo.
- File locking is not supported.
- Post-upload verification (the LFS spec's optional [`verify` action](https://github.com/git-lfs/git-lfs/blob/main/docs/api/basic-transfers.md#verification)) is not supported, because it would be redundant: every upload URL is signed for one exact size and SHA-256 checksum, so storage that checks the checksum, as R2 does, rejects anything else, and an upload that succeeds is already verified.

## Price Comparison

The table below compares monthly costs across different storage requirements. Figures are metered LFS charges only — GitHub plan seat prices are shown as the parenthetical, and both free allowances (10 GiB storage + 10 GiB/month bandwidth on Free/Pro, 250 GiB each on Team/Enterprise) are already deducted.

With the $5 Workers paid plan factored in, savings kick in around the 50 GiB mark on the free plan — earlier if the free Workers plan suffices, later if your GitHub plan's allowance covers you. The gap then grows with download volume, which R2 doesn't meter at all.

| Stored  | Downloaded / month | GitHub Free | GitHub Team       | R2     | R2 + Workers Plan |
| ------- | ------------------ | ----------- | ----------------- | ------ | ----------------- |
| 10 GiB  | 10 GiB             | $0          | $0 (+$4/user)     | $0     | $5                |
| 20 GiB  | 30 GiB             | $2.45       | $0 (+$4/user)     | $0.17  | $5.17             |
| 50 GiB  | 150 GiB            | $15.05      | $0 (+$4/user)     | $0.66  | $5.66             |
| 100 GiB | 500 GiB            | $49.18      | $21.88 (+$4/user) | $1.46  | $6.46             |
| 500 GiB | 1 TiB              | $123.03     | $85.23 (+$4/user) | $7.90  | $12.90            |
| 2 TiB   | 5 TiB              | $589.79     | $552 (+$4/user)   | $32.84 | $37.84            |

Based on August 2026 [GitHub](https://docs.github.com/en/billing/concepts/product-billing/git-lfs) and [Cloudflare](https://developers.cloudflare.com/r2/pricing/) (standard storage) prices.

## FAQ

### What if my repo is private?

Private repos are the primary use case: the worker mirrors your GitHub permissions, so collaborators use their existing credentials and outsiders get a 404 — the same "this repo doesn't exist for you" behavior GitHub itself gives. Note that a classic personal access token needs the `repo` scope to see private repositories at all.

### What if my repo is public?

Anonymous downloads just work, mirroring GitHub's own LFS behavior: the worker confirms the repo is public via an unauthenticated GitHub API lookup (which by construction can't see private repos), then serves download URLs with no credential required — so `git clone` works for anyone. Uploads always require a credential with push permission. Two caveats: a repo flipped from public to private stays anonymously downloadable for up to the five-minute authorization cache — plus the lifetime of any download URLs issued during it (`EXPIRY`, 15 minutes by default) — and if the unauthenticated GitHub API rate limit is hit the server falls back to prompting for credentials, where any GitHub account works.

### Why not use GitHub's built-in LFS support?

You should probably just stick with GitHub unless you're storing a lot of stuff or using a lot of bandwidth. The GitHub free plan provides 10 GiB of storage and bandwidth per month, and Team / Enterprise plans provide 250 GiB; past those allowances the [price comparison](#price-comparison) tips quickly in R2's favor, since GitHub meters every download and R2's egress is free.

Hosting your own LFS also provides more flexibility for moving your repo elsewhere, and sovereignty over your stored data. (For example, deleting data from GitHub LFS requires opening a support ticket.)

### What if I put the wrong path in the `.lfsconfig` url?

Almost always a clear error: unknown repos get a 404, owners outside `GITHUB_ALLOWED_OWNERS` get a 403, and token-bound credentials (OIDC, self-issued) refuse any URL that doesn't match their signed claims. The one silent case is a personal access token with a wrong-but-real repo path you can push to — uploads would land in _that_ repo's storage namespace, and downloads failing with per-object 404s are usually the tell.

### What if I have a file larger than 5 GB?

It won't work: uploads go directly to R2 as a single presigned PUT, which caps out at [R2's \~5 GB limit](https://developers.cloudflare.com/r2/platform/limits/), and the server rejects larger objects with a per-object 413. Keep such files out of LFS tracking or split them — multipart upload support would be required to lift this.

### What if I rename my GitHub repo?

Nothing breaks: objects are stored under GitHub's immutable numeric repo ID, and the GitHub API follows renames, so even stale `.lfsconfig` URLs keep resolving. Update the URL at your convenience — mainly to guard against the old name later being reused by a different repo.

### What if I transfer ownership of my GitHub repo?

The numeric repo ID survives ownership transfers, so stored objects remain accessible. Add the new owner to `GITHUB_ALLOWED_OWNERS`, redeploy, and update the `.lfsconfig` URL to the new path.

### What if I delete my repo?

The stored objects are stranded, not deleted: the worker has no deletion path, and once GitHub stops recognizing the repo nobody can authorize against it — but its objects keep occupying (and billing) bucket space under the repo's `github.com/<id>` prefix. Run `pnpm run audit` (in your clone of this repo) to list every prefix with its repository, object count, size, and status — deleted repos show as `orphaned` — then remove those prefixes from the bucket with `rclone`, the Cloudflare dashboard, or a `cf` prefix-delete job (`cf r2 buckets jobs create example-lfs --job-type prefixDelete --prefix github.com/<id>/`). This is a feature as much as a gap: it's your data in your bucket, recoverable until you delete it — unlike GitHub LFS, where purging data requires a support ticket.

### What if my repo's self-hosted somewhere?

Use [self-issued tokens](#repos-not-on-github-self-issued-tokens): the repo gets a single-segment URL (`https://lfs.example.com/<repo-name>`) and you mint signed tokens for each person — no GitHub involvement at any step.

### What if I'm using a forge other than GitHub?

Bitbucket, GitLab, and friends work today via [self-issued tokens](#repos-not-on-github-self-issued-tokens), just without the delegated authentication GitHub repos enjoy. The [URL scheme](#url-scheme) and storage layout already reserve room for authenticating through other providers natively — if you'd like that, [open an issue](https://github.com/kitschpatrol/git-lfsaver/issues).

### What if I want to migrate my repo off GitHub in the future?

No history rewriting needed: LFS objects are content-addressed, so you copy them bucket-side from the `github.com/<id>` prefix to `self/<repo-name>`, commit a `.lfsconfig` pointing at the single-segment URL, and switch collaborators to self-issued tokens. Existing clones that check out pre-migration history need a one-line `git config lfs.url` override, which takes precedence over the committed `.lfsconfig` everywhere.

### What if I'm not on GitHub now, but move there later?

The same move in reverse: once the repo exists on GitHub, look up its numeric ID (`gh api repos/<owner>/<name> --jq .id`), copy objects from `self/<repo-name>` to `github.com/<id>` in the bucket, and point `.lfsconfig` at the owner-qualified URL — GitHub credentials take over from there.

## Development

```sh
pnpm run test          # Unit tests, in the Workers runtime with storage and GitHub mocked
pnpm run test:e2e      # End-to-end tests against Wrangler's local R2 emulator
pnpm run test:e2e:live # The same tests against a real bucket
```

The end-to-end tests start the Worker with `wrangler dev` and push and clone with a real `git-lfs` client, which must be on your path. They use a throwaway self-issued token, so no GitHub credentials are involved, and an isolated Git configuration, so yours is never read.

By default storage is Wrangler's local R2 emulator, through its experimental S3-compatible endpoint. It checks signatures the way R2 does, but it does not check an upload's checksum against its content. The test that shows uploads are pinned to their hash therefore only runs in the live mode.

The live mode reads `S3_BUCKET_URL` and the four key secrets from the environment, or from the deployment's `.env` if it exists. It stores its objects under `self/e2e-…` prefixes and deletes them when it finishes. In CI the live job runs when the repository has `E2E_S3_BUCKET_URL`, `E2E_S3_READ_KEY_ID`, `E2E_S3_READ_SECRET_KEY`, `E2E_S3_READ_WRITE_KEY_ID`, and `E2E_S3_READ_WRITE_SECRET_KEY` secrets, ideally for a dedicated test bucket, and is skipped otherwise.

## Maintainers

[kitschpatrol](https://github.com/kitschpatrol)

## Acknowledgments

Cloudflare workers approach inspired by [git-lfs-s3-proxy](https://github.com/twilligon/git-lfs-s3-proxy).

GitHub authentication strategy inspired by [Alan Edwardes'](https://alanedwardes.com/) [Estranged.Lfs](https://github.com/alanedwardes/Estranged.Lfs)

<!-- contributing -->

## Contributing

[Issues](https://github.com/kitschpatrol/git-lfsaver/issues) are welcome and appreciated.

Please open an issue to discuss changes before submitting a pull request. Unsolicited PRs are unlikely to be merged.

This repository uses [ksc](https://github.com/kitschpatrol/shared-config) to handle linting and formatting with the usual tools, plus [mdat](https://github.com/kitschpatrol/mdat) for readme placeholder expansion, and [chagent](https://github.com/kitschpatrol/chagent) to maintain the [changelog](changelog.md).

<!-- /contributing -->

<!-- license -->

## License

[MIT](license.txt) © [Eric Mika](https://ericmika.com)

<!-- /license -->
