# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Entries are drafted with LLM assistance via [Chagent](https://github.com/kitschpatrol/chagent).

## [2.0.0] - 2026-12-28

### Changed

- **Breaking:** Replace `wrangler.jsonc` with `cloudflare.config.ts`, and deploy with Cloudflare's `cf` CLI instead of Wrangler. To upgrade a fork, move your custom domain to `worker.domains` and your settings to `worker.env`, delete `wrangler.jsonc`, and sign in with `cf auth login`. `pnpm run deploy` now fails if any of the five required S3 secrets is missing from both `.env` and the deployed Worker.
- Update `pnpm run token generate-key` to print the public key as a `bindings.text()` binding ready to paste into `cloudflare.config.ts`.

### Removed

- **Breaking:** Remove the deprecated `S3_BUCKET` and `S3_ENDPOINT` fallback from the Worker, `pnpm run audit`, and live end-to-end tests. Migrate existing configurations by setting `S3_BUCKET_URL` to `https://<S3_BUCKET>.<S3_ENDPOINT>`.

### Fixed

- Return an LFS `502` and log the failure when GitHub is unreachable, returns a server error, or sends malformed repository data. This avoids misleading `404` responses and unnecessary credential prompts on anonymous downloads.
- Return `403` when GitHub blocks an authenticated repository lookup for policy reasons. Report primary and secondary rate limits as `429` and forward GitHub's `Retry-After` header when present.
- Return an LFS `502` and log failures to retrieve GitHub Actions OIDC signing keys, avoiding a misleading `401` for the token.
- Reject `--host` values in `pnpm run token mint` that cannot match the token audience, including uppercase hostnames, schemes, paths, and explicit default HTTPS ports. Report invalid `--expiry` values with example durations instead of a stack trace.
- Prevent `pnpm run clean-deep` from deleting `.env`, `.env.*`, and the private token signing key in `token-signing-key.json`.

### Documentation

- Update the Cloudflare setup and upgrade guides and the 1Password environment template for `cf`, `cloudflare.config.ts`, and the required S3 secrets. Include examples for creating an R2 bucket and deleting orphaned repository prefixes with `cf`.
- Explain the Workers free plan's 50-subrequest limit and recommend `git config --global lfs.transfer.batchSize 40` for each client. Git LFS ignores this setting in `.lfsconfig`.
- Document the default `ENFORCE_MIME` checks on `Accept` and `Content-Type` and how to disable them for clients that omit the Git LFS media type.

### Maintenance

- Generate Worker types in the gitignored `.cloudflare/types` directory with `cf workers types` during builds. Remove the committed type declarations and unused build configuration.
- Switch `pnpm dev` to `cf dev`, which serves localhost over HTTP instead of HTTPS. Advance the Worker and end-to-end test compatibility date to `2026-12-17`.
- Replace `@octokit/rest` with `fetch` for GitHub repository lookups and validate the response fields with Zod. Import Zod as a namespace so unused parts are left out. Together these make the Worker bundle about 70% smaller.
- Update the pinned runtime dependency `jose` to 6.3.1.
- Load `cloudflare.config.ts` in Vitest without reading deployment secrets from `.env`. Pin the unit tests' bucket URL and MIME enforcement setting, and cover requests with MIME enforcement disabled.
- Expand transfer tests to cover GitHub policy blocks, rate limits, retry delays, repository lookup failures, and unavailable or malformed OIDC signing keys.
- Type-check the unit tests during `pnpm run lint` and resolve errors involving the generated Worker types.
- Update pnpm to 12.31.0, Wrangler, the Cloudflare Vitest plugin, and chagent. Move the ESLint 10 peer dependency exception for `eslint-plugin-jsx-a11y` to a pnpm override.
- Update the GitHub Actions used for Node.js setup, release notes, repository metadata synchronization, and dependency updates.
- Extend transfer tests to verify that an empty `S3_BUCKET_URL` returns an LFS `500` naming the setting.
- Remove obsolete `worker-configuration.d.ts` exclusions from ESLint, Prettier, and CSpell. Configure Knip to ignore `wrangler`, which the end-to-end tests invoke by path.
- Remove the pnpm minimum release age exception for `@kitschpatrol/chagent@0.9.0`.

## [1.1.0] - 2026-12-02

### Added

- Add `S3_BUCKET_URL` to configure the Worker with the bucket's full HTTP(S) S3 API URL, including virtual-hosted and path-style endpoints.

### Changed

- Update `pnpm run audit` to read `S3_BUCKET_URL` from `.env` with the legacy settings as a fallback. Report malformed URLs before listing objects and show the full URL when the bucket is empty.

### Deprecated

- Deprecate `S3_BUCKET` and `S3_ENDPOINT` in favor of `S3_BUCKET_URL`. The two settings serve as a fallback until the next major release.

### Removed

- **Breaking:** Remove the post-upload `verify` action and the `/objects/verify` endpoint, which now returns `404`. This eliminates the verification `401` that failed first pushes of new LFS objects.

### Fixed

- Fix `SignatureDoesNotMatch` errors on presigned uploads to Cloudflare R2 by signing `x-amz-checksum-sha256` and binding each upload to its declared size and SHA-256 digest.
- Return a per-object LFS `502` with the fetch error when a storage check fails to reach S3. Log the failure and continue processing the other objects in the upload or download batch.
- Return an LFS `500` to authorized callers when the bucket URL is missing or invalid, or when a required S3 key secret is unset or empty. Name the setting or secrets that need attention.

### Documentation

- Update the deployment guide and 1Password environment template to use `S3_BUCKET_URL`. Document supported endpoint styles and how the signing region is inferred.
- Explain the removal of post-upload verification, how storage providers enforce upload checksums, and how to replace a corrupted object when a provider ignores the checksum.
- Document the unit and end-to-end test commands, the Git LFS prerequisite, and the storage secrets needed for live tests in CI.
- Update the contributing guide to document chagent and link to the changelog.

### Maintenance

- Update the pinned runtime dependency `jose` to 6.2.19.
- Refresh development dependencies and GitHub Actions, including Vitest and its Cloudflare plugin, Wrangler 4.170, shared-config 8.15 and pnpm 12.25.1. Remove redundant lint exclusions and drop `unrs-resolver` from the build allowlist.
- Run chagent during release version bumps, backfill the changelog, and update the GitHub release notes action.
- Add end-to-end tests for pushes, clones, deduplication and upload validation using a real Git LFS client. Run them in CI against Wrangler's local R2 emulator and against a live bucket when configured.
- Refresh the generated Worker runtime types and declare storage secrets in both `Env` interfaces so type checking is independent of the local deployment `.env`.
- Isolate unit tests from the deployment's `.env` and make transfer tests fail on unexpected requests.

## [1.0.3] - 2026-11-01

### Maintenance

- Update runtime dependency requirements to `jose` 6.2.14 and `zod` ^4.6.7.
- Refresh development dependencies and GitHub Actions, including Vitest 5, shared-config 8.14 and pnpm 12.16.1, and set contributor Node.js support to `^24.16.0 || >=26.3.0`.
- Generate version metadata before lint, fix and release commands, and move contributor skill installation from the prepare hook to pnpm.
- Tighten release tag patterns, use the pushed tag directly, and verify that its commit is on the repository's default branch.
- Change automated dependency updates from weekly to monthly runs and standardize their pull-request title.
- Exclude loopback URLs from link checks and allow checks with no links to succeed.
- Remove stale dependency release-age exemptions and the redundant Knip exclusion for test files.

## [1.0.2] - 2026-10-07

### Maintenance

- Update runtime dependency requirements to `jose` 6.2.12 and `zod` ^4.6.5.
- Migrate Worker tests to `@cloudflare/vitest-plugin` and refresh development dependencies, pnpm, lint configuration, and corresponding source and test conventions.
- Refresh contributor scripts with install-time skill synchronization and rename the deep-clean command to `clean-deep`.
- Add a weekly and manually triggered workflow for dependency-update pull requests.
- Improve website link checks with sitemap discovery, `lychee.toml` support, and pinned discovery tools.
- Pin release and repository metadata synchronization actions to commit SHAs.

## [1.0.1] - 2026-08-12

### Maintenance

- Update Wrangler, the Cloudflare Vitest worker pool, pnpm, and the CI pnpm setup action.

## [1.0.0] - 2026-08-02

### Added

- Provide a Cloudflare Workers Git LFS batch server with persistent R2 storage, configurable S3 endpoints, and direct presigned transfers expiring after 15 minutes by default.
- Support upload deduplication, signed size and SHA-256 constraints, and post-upload verification, with a configurable upload limit just under 5 GB that leaves larger stored objects downloadable.
- Isolate repository storage by provider and immutable GitHub repository ID, preserving objects across renames and supporting both owner/repository and explicit github.com URL paths.
- Authenticate GitHub access through personal access tokens or GitHub CLI credentials, mirroring repository pull/push roles with an owner allowlist and five-minute authorization cache.
- Allow anonymous downloads from public GitHub repositories, prompting for credentials when public repository lookup is unavailable.
- Support download-only GitHub Actions OIDC authentication bound to the repository and LFS server hostname.
- Support locally verified Ed25519 tokens for non-GitHub repositories and explicit GitHub storage grants, with pull/push permissions, expiration, and revocation through key rotation.
- Provide token CLI commands to generate locally stored signing keys and mint tokens with repository, host, permission, expiry and subject options, automatically resolving GitHub grant IDs.
- Validate SHA-256 OIDs and LFS request formats, limit batches to 100 objects and request bodies to 256 KiB, and signal unsupported locking to clients.
- Return structured LFS errors for malformed repository paths, rejected credentials, GitHub rate limits, missing objects and storage failures.
- Add `pnpm run audit` with table and JSON output showing repository object counts, storage usage, and orphaned or inaccessible storage prefixes.
- Expose `/version.json` with the package version, build timestamp, Git revision, branch and commit date.

### Documentation

- Document fork-based deployment and updates, bucket credentials, Git credential helpers, `.lfsconfig` setup, and GitHub Actions checkout integration.
- Explain authentication scope and revocation caveats, storage limits and provider compatibility, repository migration and cleanup, and GitHub/R2 cost comparisons.

### Maintenance

- Establish pnpm/TypeScript development, shared linting, Worker tests, cross-platform CI, link checks, automatic version metadata generation and GitHub release automation.

[1.0.0]: https://github.com/kitschpatrol/git-lfsaver/releases/tag/v1.0.0
[1.0.1]: https://github.com/kitschpatrol/git-lfsaver/compare/v1.0.0...v1.0.1
[1.0.2]: https://github.com/kitschpatrol/git-lfsaver/compare/v1.0.1...v1.0.2
[1.0.3]: https://github.com/kitschpatrol/git-lfsaver/compare/v1.0.2...v1.0.3
[1.1.0]: https://github.com/kitschpatrol/git-lfsaver/compare/v1.0.3...v1.1.0
[2.0.0]: https://github.com/kitschpatrol/git-lfsaver/compare/v1.1.0...v2.0.0
