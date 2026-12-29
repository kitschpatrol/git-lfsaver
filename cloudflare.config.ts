/* eslint-disable ts/naming-convention -- Worker binding names are UPPER_CASE by convention */

import { bindings, defineConfig } from 'cf/config'

export default defineConfig({
	worker: {
		compatibilityDate: '2026-12-17',
		// Your domain
		domains: ['lfs.kitschpatrol.com'],
		entrypoint: 'src/index.ts',
		/**
		 * `json()` values keep their JSON types at runtime. Secrets are uploaded as
		 * strings from .env (see .template.env)
		 */
		env: {
			/* Reject requests whose Accept and Content-Type headers aren't the Git
			 * LFS media type. The official client always sends it. Set to false to
			 * accept clients that don't. */
			ENFORCE_MIME: bindings.json(true),
			/* Pre-signed URL expiry in seconds. Expiry gates when a transfer may
			 * start, not how long it may run, and git-lfs re-requests a batch when
			 * an action expires — so this only needs to cover the client's transfer
			 * queue wait, and shorter is safer (issued URLs outlive revocation). */
			EXPIRY: bindings.json(900),
			/* GitHub owners (users or orgs) whose repos may use this server. An
			 * empty array rejects everyone. Not consulted for self-issued repos. */
			GITHUB_ALLOWED_OWNERS: bindings.json(['kitschpatrol']),
			/* Maximum upload size in bytes, storage-dependent. Applies to uploads
			 * only, so lowering it never strands objects already in storage.
			 * See https://developers.cloudflare.com/r2/platform/limits/
			 */
			MAX_UPLOAD_FILE_SIZE: bindings.json(4_995_000_000),
			/* The full HTTP(S) URL of the bucket's S3 API root. The worker appends
			 * the object key. */
			S3_BUCKET_URL: bindings.secret(),
			S3_READ_KEY_ID: bindings.secret(),
			S3_READ_SECRET_KEY: bindings.secret(),
			S3_READ_WRITE_KEY_ID: bindings.secret(),
			S3_READ_WRITE_SECRET_KEY: bindings.secret(),
			/* Base64url Ed25519 public key used to verify self-issued tokens for
			 * repos that aren't on GitHub. Generate a key pair with
			 * `pnpm run token generate-key` and paste the printed value here.
			 * Empty disables self-issued tokens. */
			SELF_ISSUED_TOKEN_PUBLIC_KEY: bindings.text(''),
		},
		name: 'git-lfsaver',
		observability: {
			enabled: true,
		},
		previewUrls: false,
	},
})
