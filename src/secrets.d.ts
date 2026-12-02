/**
 * Secret bindings uploaded via `wrangler deploy --secrets-file .env` (see
 * .template.env). `wrangler types` only knows about the secrets in whatever
 * `.env` it finds, so they are declared here and merged into both generated
 * `Env` interfaces to keep the types independent of local files.
 */
/* eslint-disable ts/consistent-type-definitions -- Declaration merging with the generated Env requires an interface */
/* eslint-disable ts/naming-convention -- Binding names are UPPER_CASE by convention */
/* eslint-disable ts/no-shadow -- The generated types declare both a global and a namespaced Env */
declare namespace Cloudflare {
	interface Env {
		/**
		 * @deprecated Set `S3_BUCKET_URL` instead. Read only as a fallback when
		 *   that is unset, and will be removed in the next major version.
		 */
		S3_BUCKET: string
		/**
		 * The full HTTP(S) URL of the bucket's S3 API root. The worker appends the
		 * object key.
		 */
		S3_BUCKET_URL: string
		/**
		 * @deprecated Set `S3_BUCKET_URL` instead. Read only as a fallback when
		 *   that is unset, and will be removed in the next major version.
		 */
		S3_ENDPOINT: string
		S3_READ_KEY_ID: string
		S3_READ_SECRET_KEY: string
		S3_READ_WRITE_KEY_ID: string
		S3_READ_WRITE_SECRET_KEY: string
	}
}

// eslint-disable-next-line ts/no-empty-object-type -- Adds the secrets above to the global Env too
interface Env extends Cloudflare.Env {}
