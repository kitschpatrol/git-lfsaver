/**
 * Deprecated secrets that the worker still reads as a fallback but that
 * `cloudflare.config.ts` doesn't declare, because `cf deploy` fails when a
 * declared secret is missing. Merged into the `Env` interface generated from
 * the declared bindings.
 */
/* eslint-disable ts/consistent-type-definitions -- Declaration merging with the generated Env requires an interface */
/* eslint-disable ts/naming-convention -- Binding names are UPPER_CASE by convention */
declare namespace Cloudflare {
	interface Env {
		/**
		 * @deprecated Set `S3_BUCKET_URL` instead. Read only as a fallback when that
		 *   is unset, and will be removed in the next major version.
		 */
		S3_BUCKET: string
		/**
		 * @deprecated Set `S3_BUCKET_URL` instead. Read only as a fallback when that
		 *   is unset, and will be removed in the next major version.
		 */
		S3_ENDPOINT: string
	}
}
