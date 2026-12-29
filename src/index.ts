/* eslint-disable ts/naming-convention */

import type { JWTPayload } from 'jose'
import { AwsClient } from 'aws4fetch'
import { createRemoteJWKSet, decodeJwt, errors, importJWK, jwtVerify } from 'jose'
import * as z from 'zod'
import type {
	GitLfsBatchResponse,
	GitLfsBatchResponseErrorObject,
	GitLfsBatchResponseObject,
} from './schemas'
import { gitLfsBatchRequestSchema, gitLfsBatchResponseSchema } from './schemas'
import {
	selfIssuedGitHubGrantClaimsSchema,
	selfIssuedTokenClaimsSchema,
	selfIssuedTokenIssuer,
} from './self-issued'
import versionInfo from './version.json'

// The fields used from https://docs.github.com/en/rest/repos/repos#get-a-repository
const gitHubRepositorySchema = z.object({
	full_name: z.string(),
	id: z.number().int().positive(),
	owner: z.object({ login: z.string() }),
	// Absent from unauthenticated responses
	permissions: z.object({ pull: z.boolean(), push: z.boolean() }).optional(),
})

type GitHubRepositoryInfo = z.infer<typeof gitHubRepositorySchema>

type GitHubRepositoryResult =
	| { repoInfo: GitHubRepositoryInfo; type: 'found' }
	| { retryAfter: string | undefined; type: 'rate-limited' }
	| { type: 'forbidden' }
	| { type: 'not-found' }
	| { type: 'unauthorized' }
	| { type: 'unavailable' }

type AuthorizationResult = { errorResponse: Response } | { storagePrefix: string }

// GitHub repos are addressed as /<owner>/<repo>/…, self-issued (non-GitHub)
// repos as /<repo-name>/… — the path shape selects the credential type
type RepositoryAddress =
	{ name: string; type: 'self' } | { owner: string; repo: string; type: 'github' }

type ObjectContext = {
	bucketUrl: string
	env: Env
	readOnlyClient: AwsClient
	readWriteClient: AwsClient
	storagePrefix: string
}

const mime = 'application/vnd.git-lfs+json'

// Tells git-lfs to prompt for Basic credentials instead of looping on a bare 401
const unauthorizedHeaders = { 'LFS-Authenticate': 'Basic realm="Git LFS"' }

// GitHub Actions OIDC tokens are verified against this issuer's JWKS
const githubActionsIssuer = 'https://token.actions.githubusercontent.com'

let githubActionsJwks: ReturnType<typeof createRemoteJWKSet> | undefined

function getGitHubActionsJwks(): ReturnType<typeof createRemoteJWKSet> {
	// Cached at module level so fetched keys survive across requests in an isolate
	githubActionsJwks ??= createRemoteJWKSet(new URL(`${githubActionsIssuer}/.well-known/jwks`))
	return githubActionsJwks
}

let selfIssuedKeyCache: undefined | { key: CryptoKey | Uint8Array; publicKey: string }

async function getSelfIssuedPublicKey(publicKey: string): Promise<CryptoKey | Uint8Array> {
	// Cached at module level like the JWKS; keyed by the binding value so a
	// rotated key takes effect without an isolate restart
	if (selfIssuedKeyCache?.publicKey !== publicKey) {
		selfIssuedKeyCache = {
			key: await importJWK({ crv: 'Ed25519', kty: 'OKP', x: publicKey }, 'EdDSA'),
			publicKey,
		}
	}

	return selfIssuedKeyCache.key
}

// eslint-disable-next-line no-control-regex
const controlCharacterRegex = /[\u{0}-\u{1F}\u{7F}]/v

const trailingSlashesRegex = /\/+$/v

// Storage keys are namespaced per provider (`github.com/<id>/…`,
// `self/<name>/…`) so future forges can never collide with existing prefixes
const githubStoragePrefix = 'github.com'

// The batch spec caps requests at 100 objects (a few tens of KiB of JSON), so
// this generous limit only blocks abuse: Workers accept request bodies up to
// 100 MB, and the body is read before authorization because the operation
// claim inside it selects the auth policy
const maxRequestBodyBytes = 256 * 1024

type CachedAuthorization = {
	expiresAt: number
	permissions: { pull: boolean; push: boolean }
	storagePrefix: string
}

// Short-lived per-isolate cache of GitHub authorization results, keyed by a
// hash of the credential (the credential itself is never stored). Cuts the
// GitHub API round-trip on repeated batches. The tradeoff: a revoked token or
// changed permission can linger for up to the TTL.
const authorizationCache = new Map<string, CachedAuthorization>()
const authorizationCacheTtl = 5 * 60 * 1000
const authorizationCacheMaxEntries = 1000

async function getAuthorizationCacheKey(
	credential: string,
	owner: string,
	repository: string,
): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(credential))
	const hash = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, '0'),
	).join('')
	return `${hash}:${owner.toLowerCase()}/${repository.toLowerCase()}`
}

function getCachedAuthorization(key: string): CachedAuthorization | undefined {
	const cached = authorizationCache.get(key)
	if (cached === undefined) {
		return undefined
	}

	if (cached.expiresAt <= Date.now()) {
		authorizationCache.delete(key)
		return undefined
	}

	return cached
}

function setCachedAuthorization(key: string, value: Omit<CachedAuthorization, 'expiresAt'>): void {
	// Bound memory by dropping the oldest entry once full (Maps preserve
	// insertion order)
	if (authorizationCache.size >= authorizationCacheMaxEntries) {
		const oldestKey = authorizationCache.keys().next().value
		if (oldestKey !== undefined) {
			authorizationCache.delete(oldestKey)
		}
	}

	authorizationCache.set(key, { ...value, expiresAt: Date.now() + authorizationCacheTtl })
}

export default {
	async fetch(request, env, _context): Promise<Response> {
		const requestId = request.headers.get('cf-ray') ?? 'unknown'
		const url = new URL(request.url)

		const staticResponse = getStaticResponse(request, url, requestId)
		if (staticResponse !== undefined) {
			return staticResponse
		}

		// Locking is not supported: 404 is the spec's signal for that, and makes
		// clients disable lock verification automatically
		if (url.pathname.endsWith('/locks') || url.pathname.includes('/locks/')) {
			return lfsErrorResponse('This LFS server does not support locking.', requestId, 404)
		}

		// All LFS requests are POSTs
		if (request.method !== 'POST') {
			return lfsErrorResponse('Only POST requests are allowed.', requestId, 405, {
				Allow: 'POST',
			})
		}

		const mimeResponse = getInvalidMimeResponse(request, env, requestId)
		if (mimeResponse !== undefined) {
			return mimeResponse
		}

		const pathParts = url.pathname.split('/')
		if (url.pathname.endsWith('/objects/batch') && pathParts.length >= 4 && pathParts.length <= 6) {
			const parsed = parseRepositoryAddress(pathParts, url.pathname, env, requestId)
			return 'errorResponse' in parsed
				? parsed.errorResponse
				: handleBatch(request, env, parsed.address, requestId)
		}

		return lfsErrorResponse('Not found.', requestId, 404)
	},
} satisfies ExportedHandler<Env>

/**
 * Repos are addressed by the path segments before `/objects/batch`, and the
 * segment count selects the provider:
 *
 * - `/<repo-name>` — self-issued (non-GitHub) repos
 * - `/<owner>/<repo>` — GitHub (the default provider)
 * - `/<host>/<owner>/<repo>` — explicit provider host; only github.com today,
 *   other forges reserved for later
 */
function parseRepositoryAddress(
	pathParts: string[],
	pathname: string,
	env: Env,
	requestId: string,
): { address: RepositoryAddress } | { errorResponse: Response } {
	let repositorySegments: string[]
	try {
		repositorySegments = pathParts.slice(1, -2).map((part) => decodeURIComponent(part))
	} catch {
		// Malformed percent-encoding (e.g. "%zz") throws URIError; without this
		// it would surface as an unauthenticated 500
		return {
			errorResponse: lfsErrorResponse(
				`Invalid percent-encoding in request URL pathname "${pathname}". Double check your lfs.url value in your .lfsconfig file.`,
				requestId,
				422,
			),
		}
	}

	if (repositorySegments.some((segment) => segment.length === 0)) {
		return {
			errorResponse: lfsErrorResponse(
				`Invalid request URL pathname, expect "/<owner>/<repo>/objects/batch" (GitHub), "/<host>/<owner>/<repo>/objects/batch", or "/<repo-name>/objects/batch" (self-issued), received "${pathname}" Double check your lfs.url value in your .lfsconfig file.`,
				requestId,
				422,
			),
		}
	}

	if (repositorySegments.length === 1) {
		return { address: { name: repositorySegments[0] ?? '', type: 'self' } }
	}

	if (repositorySegments.length === 3) {
		const host = (repositorySegments.shift() ?? '').toLowerCase()
		if (host !== 'github.com') {
			return {
				errorResponse: lfsErrorResponse(
					`Unsupported provider host "${host}". Only "github.com" repositories are supported on explicit three-segment paths.`,
					requestId,
					404,
				),
			}
		}
	}

	const [owner = '', repository = ''] = repositorySegments

	// Reject repos outside the allowlist before doing any real work, otherwise
	// anyone with a GitHub account can store objects in the bucket. Self-issued
	// (single-segment) paths skip this: their authorization is the admin-signed
	// token itself.
	if (!isOwnerAllowed(owner, env.GITHUB_ALLOWED_OWNERS)) {
		return {
			errorResponse: lfsErrorResponse(
				`Repository owner "${owner}" is not allowed to use this LFS server.`,
				requestId,
				403,
			),
		}
	}

	return { address: { owner, repo: repository, type: 'github' } }
}

function getStaticResponse(request: Request, url: URL, requestId: string): Response | undefined {
	if (url.pathname === '/') {
		if (request.method === 'GET') {
			return new Response(
				'<!DOCTYPE html><html style="background-color:lightseagreen;"><head><meta charset="utf-8"><title>Git LFSaver</title></head><body style="margin:0;padding:0;height:100vh;display:flex;align-items:center;justify-content:center"><h1 style="margin:0;font-size:6em">🛟</h1></body></html>',
				{
					headers: {
						'Content-Type': 'text/html; charset=utf-8',
					},
				},
			)
		}

		return Response.json(
			{
				message: 'Only GET requests are allowed at the LFS server root.',
				request_id: requestId,
			},
			{
				headers: { Allow: 'GET' },
				status: 405,
			},
		)
	}

	if (url.pathname === '/version.json') {
		if (request.method === 'GET') {
			// Regenerated by the build script before every deploy, so this
			// reports the state of the working tree the deploy was made from
			return Response.json(versionInfo, {
				headers: { 'Cache-Control': 'no-store' },
			})
		}

		return Response.json(
			{
				message: 'Only GET requests are allowed for version info.',
				request_id: requestId,
			},
			{
				headers: { Allow: 'GET' },
				status: 405,
			},
		)
	}

	if (url.pathname === '/favicon.ico') {
		const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='48' height='48' viewBox='0 0 16 16'><text x='0' y='14'>🛟</text></svg>`
		return new Response(svg, {
			headers: {
				'Cache-Control': 'public, max-age=86400',
				'Content-Type': 'image/svg+xml',
			},
			status: 200,
		})
	}

	return undefined
}

function getInvalidMimeResponse(
	request: Request,
	env: Env,
	requestId: string,
): Response | undefined {
	if (
		// eslint-disable-next-line ts/no-unnecessary-condition
		env.ENFORCE_MIME &&
		(!request.headers.get('Accept')?.startsWith(mime) ||
			!request.headers.get('Content-Type')?.startsWith(mime))
	) {
		return lfsErrorResponse(
			`Invalid request headers, expect "Accept: ${mime}" and "Content-Type: ${mime}", received "${request.headers.get(
				'Accept',
			)}" and "${request.headers.get('Content-Type')}"`,
			requestId,
			406,
		)
	}

	return undefined
}

/**
 * Reads and parses a JSON request body, enforcing {@link maxRequestBodyBytes} by
 * streaming rather than trusting the Content-Length header (chunked requests
 * can omit it). Bounds the memory an unauthenticated request can consume, since
 * bodies are read before authorization.
 */
async function readJsonBody(
	request: Request,
	requestId: string,
): Promise<{ errorResponse: Response } | { raw: unknown }> {
	if (request.body === null) {
		return { errorResponse: lfsErrorResponse('Request body is not valid JSON.', requestId, 422) }
	}

	const chunks: Uint8Array[] = []
	let total = 0
	for await (const chunk of request.body) {
		total += chunk.byteLength
		if (total > maxRequestBodyBytes) {
			// Breaking out of iteration cancels the underlying stream
			return {
				errorResponse: lfsErrorResponse(
					`Request body exceeds the maximum allowed size of ${maxRequestBodyBytes} bytes.`,
					requestId,
					413,
				),
			}
		}

		chunks.push(chunk)
	}

	const bytes = new Uint8Array(total)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}

	try {
		return { raw: JSON.parse(new TextDecoder().decode(bytes)) as unknown }
	} catch {
		return { errorResponse: lfsErrorResponse('Request body is not valid JSON.', requestId, 422) }
	}
}

async function handleBatch(
	request: Request,
	env: Env,
	address: RepositoryAddress,
	requestId: string,
): Promise<Response> {
	// Read and validate the request
	const bodyResult = await readJsonBody(request, requestId)
	if ('errorResponse' in bodyResult) {
		return bodyResult.errorResponse
	}

	const result = gitLfsBatchRequestSchema.safeParse(bodyResult.raw)
	if (!result.success) {
		return lfsErrorResponse(z.prettifyError(result.error), requestId, 422)
	}

	const { hash_algo, objects, operation } = result.data

	const authorization = await authorizeRequest(request, env, address, operation, requestId)
	if ('errorResponse' in authorization) {
		return authorization.errorResponse
	}

	const bucketUrl = resolveBucketUrl(env)
	if (bucketUrl === undefined) {
		return lfsErrorResponse(
			"Storage is not configured correctly. Set S3_BUCKET_URL to the full HTTP(S) URL of the bucket's S3 API root, without a query string or fragment.",
			requestId,
			500,
		)
	}

	const missingKeySecrets = getMissingS3KeySecrets(env)
	if (missingKeySecrets.length > 0) {
		return lfsErrorResponse(
			`Storage is not configured correctly. Set the missing storage key secrets: ${missingKeySecrets.join(', ')}.`,
			requestId,
			500,
		)
	}

	const context: ObjectContext = {
		bucketUrl,
		env,
		...createS3Clients(env),
		storagePrefix: authorization.storagePrefix,
	}

	const response: GitLfsBatchResponse = {
		hash_algo,
		objects: await Promise.all(
			objects.map(async ({ oid, size }) => processObject(oid, size, operation, context)),
		),
		transfer: 'basic',
	}

	const responseResult = gitLfsBatchResponseSchema.safeParse(response)
	if (!responseResult.success) {
		return lfsErrorResponse(
			`Server created bad response:\n${z.prettifyError(responseResult.error)}`,
			requestId,
			500,
		)
	}

	return Response.json(response, {
		headers: {
			'Cache-Control': 'no-store',
			'Content-Type': mime,
		},
		status: 200,
	})
}

async function authorizeRequest(
	request: Request,
	env: Env,
	address: RepositoryAddress,
	operation: 'download' | 'upload',
	requestId: string,
): Promise<AuthorizationResult> {
	const credential = getCredential(request)
	if (credential === undefined) {
		// Public GitHub repos allow anonymous downloads, mirroring GitHub's own
		// LFS behavior; everything else requires a credential
		if (operation === 'download' && address.type === 'github') {
			return authorizeAnonymousDownload(address.owner, address.repo, env, requestId)
		}

		return {
			errorResponse: lfsErrorResponse(
				'No credential provided. Send a GitHub personal access token, a GitHub Actions OIDC token, or a self-issued token as the Basic auth password.',
				requestId,
				401,
				unauthorizedHeaders,
			),
		}
	}

	const audience = new URL(request.url).host
	// The issuer claim only routes the token to a verifier; nothing is trusted
	// until the signature check inside that verifier passes
	const isSelfIssuedToken =
		isJsonWebToken(credential) && getUnverifiedIssuer(credential) === selfIssuedTokenIssuer

	if (address.type === 'self') {
		if (!isSelfIssuedToken) {
			return {
				errorResponse: lfsErrorResponse(
					`Repository "${address.name}" is addressed without an owner segment, so it accepts only self-issued tokens. GitHub repositories use "/<owner>/<repo>" URLs instead.`,
					requestId,
					401,
					unauthorizedHeaders,
				),
			}
		}

		return authorizeSelfIssuedToken(credential, audience, env, address, operation, requestId)
	}

	const { owner, repo } = address
	if (isSelfIssuedToken) {
		// Owner-qualified paths accept self-issued tokens only when they carry
		// an explicit GitHub repo grant (minted with an owner-qualified --repo)
		return authorizeSelfIssuedToken(credential, audience, env, address, operation, requestId)
	}

	if (isJsonWebToken(credential)) {
		return authorizeGitHubActionsToken(credential, audience, owner, repo, operation, requestId)
	}

	const cacheKey = await getAuthorizationCacheKey(credential, owner, repo)
	const cached = getCachedAuthorization(cacheKey)
	if (cached !== undefined) {
		return hasOperationPermission(cached.permissions, operation)
			? { storagePrefix: cached.storagePrefix }
			: { errorResponse: operationForbiddenResponse(operation, owner, repo, requestId) }
	}

	const repositoryResult = await getGitHubRepositoryInfo(owner, repo, credential)
	if (repositoryResult.type !== 'found') {
		return { errorResponse: gitHubFailureResponse(repositoryResult, owner, repo, requestId) }
	}

	const ownerResponse = resolvedOwnerForbiddenResponse(repositoryResult.repoInfo, env, requestId)
	if (ownerResponse !== undefined) {
		return { errorResponse: ownerResponse }
	}

	const permissions = {
		pull: repositoryResult.repoInfo.permissions?.pull ?? false,
		push: repositoryResult.repoInfo.permissions?.push ?? false,
	}

	// The numeric GitHub repo ID keys the storage prefix to prevent side-channel
	// attacks while remaining robust to repo name changes — GitHub's rename
	// redirects preserve authorization continuity, but only the immutable,
	// never-reused ID preserves addressing continuity
	const storagePrefix = `${githubStoragePrefix}/${repositoryResult.repoInfo.id}`
	setCachedAuthorization(cacheKey, { permissions, storagePrefix })

	return hasOperationPermission(permissions, operation)
		? { storagePrefix }
		: { errorResponse: operationForbiddenResponse(operation, owner, repo, requestId) }
}

/**
 * GitHub follows rename and transfer redirects, so the URL's owner (already
 * allowlist-checked before lookup) may not be the repo's current owner.
 * Re-checking the resolved owner keeps redirects working for renames and
 * transfers within the allowlist, but stops a repo transferred out of it from
 * using this server through its old URL — otherwise the new owner would retain
 * indefinite access to the bucket.
 */
function resolvedOwnerForbiddenResponse(
	repositoryInfo: GitHubRepositoryInfo,
	env: Env,
	requestId: string,
): Response | undefined {
	const resolvedOwner = repositoryInfo.owner.login
	return isOwnerAllowed(resolvedOwner, env.GITHUB_ALLOWED_OWNERS)
		? undefined
		: lfsErrorResponse(
				`Repository "${repositoryInfo.full_name}" is owned by "${resolvedOwner}", which is not allowed to use this LFS server.`,
				requestId,
				403,
			)
}

async function authorizeAnonymousDownload(
	owner: string,
	repository: string,
	env: Env,
	requestId: string,
): Promise<AuthorizationResult> {
	// An unauthenticated GitHub API hit can only ever see public repos, so a
	// successful lookup is proof of public visibility. Cached like credentialed
	// authorizations; the "anonymous:" prefix can't collide with the hex
	// credential hashes used as cache keys
	const cacheKey = `anonymous:${owner.toLowerCase()}/${repository.toLowerCase()}`
	const cached = getCachedAuthorization(cacheKey)
	if (cached !== undefined) {
		return { storagePrefix: cached.storagePrefix }
	}

	const repositoryResult = await getGitHubRepositoryInfo(owner, repository, undefined)
	if (repositoryResult.type === 'rate-limited') {
		// Unauthenticated GitHub API calls share a per-IP rate limit across
		// Workers tenants, so fall back to asking for credentials
		return {
			errorResponse: lfsErrorResponse(
				'Anonymous access is temporarily unavailable (GitHub API rate limit). Authenticate to proceed.',
				requestId,
				401,
				unauthorizedHeaders,
			),
		}
	}

	// Credentials wouldn't help, so don't prompt for them
	if (repositoryResult.type === 'unavailable') {
		return { errorResponse: gitHubUnavailableResponse(requestId) }
	}

	if (repositoryResult.type !== 'found') {
		return {
			errorResponse: lfsErrorResponse(
				`No public GitHub repository found for "${owner}/${repository}". Authenticate to access private repositories.`,
				requestId,
				401,
				unauthorizedHeaders,
			),
		}
	}

	const ownerResponse = resolvedOwnerForbiddenResponse(repositoryResult.repoInfo, env, requestId)
	if (ownerResponse !== undefined) {
		return { errorResponse: ownerResponse }
	}

	const storagePrefix = `${githubStoragePrefix}/${repositoryResult.repoInfo.id}`
	setCachedAuthorization(cacheKey, { permissions: { pull: true, push: false }, storagePrefix })
	return { storagePrefix }
}

function gitHubFailureResponse(
	failure: Exclude<GitHubRepositoryResult, { type: 'found' }>,
	owner: string,
	repository: string,
	requestId: string,
): Response {
	switch (failure.type) {
		case 'forbidden': {
			// Retrying can't fix a policy block, and the repo may well exist, so
			// this is neither a 429 nor a 404
			return lfsErrorResponse(
				`GitHub refused the lookup of "${owner}/${repository}". Check your token's access restrictions (e.g. SAML SSO authorization).`,
				requestId,
				403,
			)
		}

		case 'not-found': {
			return lfsErrorResponse(
				`No GitHub repository found for "${owner}/${repository}".`,
				requestId,
				404,
			)
		}

		case 'rate-limited': {
			// The client waits and retries on 429, honoring Retry-After
			return lfsErrorResponse(
				`GitHub rate-limited the lookup of "${owner}/${repository}". Try again later.`,
				requestId,
				429,
				failure.retryAfter === undefined ? {} : { 'Retry-After': failure.retryAfter },
			)
		}

		case 'unauthorized': {
			return lfsErrorResponse(
				'GitHub rejected the provided credentials.',
				requestId,
				401,
				unauthorizedHeaders,
			)
		}

		case 'unavailable': {
			return gitHubUnavailableResponse(requestId)
		}
	}
}

function gitHubUnavailableResponse(requestId: string): Response {
	return lfsErrorResponse(
		'Could not reach GitHub to check access to the repository. Try again later.',
		requestId,
		502,
	)
}

function operationForbiddenResponse(
	operation: 'download' | 'upload',
	owner: string,
	repository: string,
	requestId: string,
): Response {
	return lfsErrorResponse(
		`Not authorized to ${operation} in repository "${owner}/${repository}". Check permissions on your GitHub personal access token.`,
		requestId,
		403,
	)
}

function hasOperationPermission(
	permissions: { pull: boolean; push: boolean },
	operation: 'download' | 'upload',
): boolean {
	return operation === 'download' ? permissions.pull : permissions.push
}

async function authorizeGitHubActionsToken(
	token: string,
	audience: string,
	owner: string,
	repository: string,
	operation: 'download' | 'upload',
	requestId: string,
): Promise<AuthorizationResult> {
	let payload: JWTPayload
	try {
		const result = await jwtVerify(token, getGitHubActionsJwks(), {
			algorithms: ['RS256'],
			audience,
			issuer: githubActionsIssuer,
		})
		payload = result.payload
	} catch (error) {
		if (isKeyFetchError(error)) {
			console.error('Could not fetch the GitHub Actions OIDC keys:', error)
			return { errorResponse: gitHubUnavailableResponse(requestId) }
		}

		return {
			errorResponse: lfsErrorResponse(
				`GitHub Actions OIDC token verification failed. Request the token with audience "${audience}".`,
				requestId,
				401,
				unauthorizedHeaders,
			),
		}
	}

	// The cryptographically verified repo identity must match the request path
	const claimedRepository = payload.repository
	if (
		typeof claimedRepository !== 'string' ||
		claimedRepository.toLowerCase() !== `${owner}/${repository}`.toLowerCase()
	) {
		return {
			errorResponse: lfsErrorResponse(
				`OIDC token was not issued for repository "${owner}/${repository}".`,
				requestId,
				403,
			),
		}
	}

	// CI has no need to push LFS objects, so OIDC access stays read-only
	if (operation !== 'download') {
		return {
			errorResponse: lfsErrorResponse(
				'GitHub Actions OIDC tokens are only authorized to download. Upload with a personal access token instead.',
				requestId,
				403,
			),
		}
	}

	// The same numeric repo ID the GitHub API reports, so both GitHub auth
	// paths address the same storage namespace
	const repositoryId = Number(payload.repository_id)
	if (!Number.isInteger(repositoryId) || repositoryId <= 0) {
		return {
			errorResponse: lfsErrorResponse(
				'OIDC token is missing a valid repository_id claim.',
				requestId,
				403,
			),
		}
	}

	return { storagePrefix: `${githubStoragePrefix}/${repositoryId}` }
}

async function authorizeSelfIssuedToken(
	token: string,
	audience: string,
	env: Env,
	address: RepositoryAddress,
	operation: 'download' | 'upload',
	requestId: string,
): Promise<AuthorizationResult> {
	const publicKey = env.SELF_ISSUED_TOKEN_PUBLIC_KEY
	// eslint-disable-next-line ts/no-unnecessary-condition -- The generated type narrows to the deployment's literal value
	if (publicKey === '') {
		return {
			errorResponse: lfsErrorResponse(
				'This server does not accept self-issued tokens. Set the SELF_ISSUED_TOKEN_PUBLIC_KEY variable to enable them.',
				requestId,
				401,
				unauthorizedHeaders,
			),
		}
	}

	let key: Awaited<ReturnType<typeof getSelfIssuedPublicKey>>
	try {
		key = await getSelfIssuedPublicKey(publicKey)
	} catch {
		return {
			errorResponse: lfsErrorResponse(
				'SELF_ISSUED_TOKEN_PUBLIC_KEY is not a valid Ed25519 public key. Expect the base64url value printed by `pnpm run token generate-key`.',
				requestId,
				500,
			),
		}
	}

	let payload: JWTPayload
	try {
		const result = await jwtVerify(token, key, {
			algorithms: ['EdDSA'],
			audience,
			issuer: selfIssuedTokenIssuer,
			requiredClaims: ['exp'],
		})
		payload = result.payload
	} catch {
		return {
			errorResponse: lfsErrorResponse(
				`Self-issued token verification failed. Mint the token for host "${audience}" with \`pnpm run token mint\`.`,
				requestId,
				401,
				unauthorizedHeaders,
			),
		}
	}

	if (address.type === 'github') {
		// Owner-qualified paths require an explicit GitHub repo grant: the
		// admin-asserted numeric ID pins the token to the same storage prefix
		// the GitHub credential paths resolve, bypassing GitHub's permission
		// model for collaborators without GitHub accounts
		const grantResult = selfIssuedGitHubGrantClaimsSchema.safeParse(payload)
		if (!grantResult.success) {
			return {
				errorResponse: lfsErrorResponse(
					`This self-issued token does not grant access to GitHub repository "${address.owner}/${address.repo}". Mint one with \`pnpm run token mint --repo ${address.owner}/${address.repo}\`.`,
					requestId,
					403,
				),
			}
		}

		const grant = grantResult.data
		if (grant.repo.toLowerCase() !== `${address.owner}/${address.repo}`.toLowerCase()) {
			return {
				errorResponse: lfsErrorResponse(
					`Self-issued token was not issued for repository "${address.owner}/${address.repo}".`,
					requestId,
					403,
				),
			}
		}

		if (!hasOperationPermission(grant, operation)) {
			return {
				errorResponse: lfsErrorResponse(
					`This self-issued token is not authorized to ${operation} in repository "${address.owner}/${address.repo}".`,
					requestId,
					403,
				),
			}
		}

		return { storagePrefix: `${githubStoragePrefix}/${grant.github_repo_id}` }
	}

	const claimsResult = selfIssuedTokenClaimsSchema.safeParse(payload)
	if (!claimsResult.success) {
		return {
			errorResponse: lfsErrorResponse(
				`Self-issued token has invalid claims:\n${z.prettifyError(claimsResult.error)}`,
				requestId,
				403,
			),
		}
	}

	const claims = claimsResult.data
	if (claims.repo.toLowerCase() !== address.name.toLowerCase()) {
		return {
			errorResponse: lfsErrorResponse(
				`Self-issued token was not issued for repository "${address.name}".`,
				requestId,
				403,
			),
		}
	}

	if (!hasOperationPermission(claims, operation)) {
		return {
			errorResponse: lfsErrorResponse(
				`This self-issued token is not authorized to ${operation} in repository "${address.name}".`,
				requestId,
				403,
			),
		}
	}

	// The "self/" namespace keeps admin-chosen repo names disjoint from every
	// provider namespace (github.com/…, and any future forge). Renaming a repo
	// moves its prefix, so objects must be copied or re-uploaded after a rename.
	return { storagePrefix: `self/${claims.repo.toLowerCase()}` }
}

/**
 * Tells a failure to fetch the signing keys apart from an invalid token. Jose
 * passes on whatever `fetch` rejected with, and otherwise reports a timeout, an
 * invalid key set, or its generic error for a bad HTTP response.
 */
function isKeyFetchError(error: unknown): boolean {
	return (
		!(error instanceof errors.JOSEError) ||
		['ERR_JOSE_GENERIC', 'ERR_JWKS_INVALID', 'ERR_JWKS_TIMEOUT'].includes(error.code)
	)
}

function getUnverifiedIssuer(token: string): string | undefined {
	try {
		return decodeJwt(token).iss
	} catch {
		return undefined
	}
}

function isJsonWebToken(credential: string): boolean {
	// GitHub PATs never contain dots; JWTs are three dot-separated base64url
	// segments starting with the encoded {"alg"... header
	return credential.startsWith('eyJ') && credential.split('.').length === 3
}

function lfsErrorResponse(
	message: string,
	requestId: string,
	status: number,
	headers: Record<string, string> = {},
): Response {
	return Response.json(
		{ message, request_id: requestId },
		{ headers: { 'Content-Type': mime, ...headers }, status },
	)
}

function isOwnerAllowed(owner: string, allowedOwners: string[]): boolean {
	// GitHub owner names are case-insensitive; an empty allowlist rejects
	// everyone (fail closed)
	return allowedOwners.some((entry) => entry.toLowerCase() === owner.toLowerCase())
}

function getCredential(request: Request): string | undefined {
	const authHeader = request.headers.get('Authorization')
	if (authHeader === null || authHeader === '') {
		return undefined
	}

	const [scheme, encoded] = authHeader.split(' ', 2)
	if (scheme !== 'Basic' || encoded === undefined || encoded === '') {
		return undefined
	}

	try {
		// eslint-disable-next-line no-restricted-globals
		const decoded = atob(encoded)

		// Check for control characters before normalization
		if (controlCharacterRegex.test(decoded)) {
			return undefined
		}

		const normalized = decoded.normalize()
		const colonIndex = normalized.indexOf(':')

		// The credential is the part after the colon
		return colonIndex === -1 ? undefined : normalized.slice(colonIndex + 1)
	} catch {
		// The atob call throws on invalid base64
		return undefined
	}
}

async function getGitHubRepositoryInfo(
	owner: string,
	repository: string,
	personalAccessToken: string | undefined,
): Promise<GitHubRepositoryResult> {
	const headers: Record<string, string> = {
		Accept: 'application/vnd.github+json',
		// GitHub rejects requests without one
		'User-Agent': 'git-lfsaver',
	}
	if (personalAccessToken !== undefined) {
		headers.Authorization = `Bearer ${personalAccessToken}`
	}

	try {
		const response = await fetch(
			`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}`,
			{ headers },
		)

		// Distinguish bad credentials from missing/inaccessible repos so clients
		// get a credential prompt rather than a misleading 404
		if (response.status === 401) {
			return { type: 'unauthorized' }
		}

		if (await isGitHubRateLimit(response)) {
			return { retryAfter: response.headers.get('Retry-After') ?? undefined, type: 'rate-limited' }
		}

		if (response.status === 403) {
			return { type: 'forbidden' }
		}

		if (response.status >= 500) {
			console.error(`GitHub returned HTTP ${response.status} for "${owner}/${repository}".`)
			return { type: 'unavailable' }
		}

		return response.ok
			? { repoInfo: gitHubRepositorySchema.parse(await response.json()), type: 'found' }
			: { type: 'not-found' }
	} catch (error) {
		// The request never completed, or the response wasn't a repository
		console.error(`GitHub lookup failed for "${owner}/${repository}":`, error)
		return { type: 'unavailable' }
	}
}

/**
 * GitHub sends 403 for policy blocks as well as rate limits. A rate limit has
 * an exhausted quota or a Retry-After header, except that a secondary limit may
 * only be named in the message.
 *
 * https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit
 */
async function isGitHubRateLimit(response: Response): Promise<boolean> {
	if (response.status !== 403) {
		return response.status === 429
	}

	const message = await response.text()
	return (
		response.headers.has('Retry-After') ||
		response.headers.get('X-RateLimit-Remaining') === '0' ||
		message.toLowerCase().includes('rate limit')
	)
}

const s3KeySecretNames = [
	'S3_READ_KEY_ID',
	'S3_READ_SECRET_KEY',
	'S3_READ_WRITE_KEY_ID',
	'S3_READ_WRITE_SECRET_KEY',
] as const

/**
 * Finds the storage key secrets that are unset or empty, so a misconfigured
 * deployment can be reported as an LFS error before {@link createS3Clients}
 * runs. aws4fetch throws on an absent key, which would escape as an opaque
 * Worker exception, and signs with an empty one, which storage would only
 * reject later as an unexplained per-object failure.
 *
 * @returns The names of the missing secrets, empty when all four are set.
 */
function getMissingS3KeySecrets(env: Env): string[] {
	// Unset secrets are absent at runtime, whatever the declared types say
	const secrets: Partial<Env> = env
	return s3KeySecretNames.filter((name) => secrets[name] === undefined || secrets[name] === '')
}

function createS3Clients(env: Env): { readOnlyClient: AwsClient; readWriteClient: AwsClient } {
	// The aws4fetch default of 10 retries with backoff would turn a 100-object
	// batch into over a thousand subrequests during a storage outage, blowing
	// the Workers subrequest limit. Fail fast instead; the git-lfs client has
	// its own retry logic.
	//
	// The service is stated because aws4fetch can only infer it from hostnames
	// it recognizes, which leaves out custom domains and local endpoints. The
	// region is left to inference, since it varies by provider
	return {
		readOnlyClient: new AwsClient({
			accessKeyId: env.S3_READ_KEY_ID,
			retries: 0,
			secretAccessKey: env.S3_READ_SECRET_KEY,
			service: 's3',
		}),
		readWriteClient: new AwsClient({
			accessKeyId: env.S3_READ_WRITE_KEY_ID,
			retries: 0,
			secretAccessKey: env.S3_READ_WRITE_SECRET_KEY,
			service: 's3',
		}),
	}
}

/**
 * Resolves the root URL of the bucket's S3 API, to which object keys are
 * appended, from `S3_BUCKET_URL`.
 *
 * @returns The URL without a trailing slash, or `undefined` when the
 *   configuration does not yield an HTTP(S) URL free of query string and
 *   fragment.
 */
function resolveBucketUrl(env: Env): string | undefined {
	// Unset secrets are absent at runtime, whatever the declared types say
	const { S3_BUCKET_URL: rawUrl } = env as Partial<Env>
	if (rawUrl === undefined || !URL.canParse(rawUrl)) {
		return undefined
	}

	const url = new URL(rawUrl)
	const isSupported =
		['http:', 'https:'].includes(url.protocol) && url.search === '' && url.hash === ''
	return isSupported ? `${url.origin}${url.pathname.replace(trailingSlashesRegex, '')}` : undefined
}

function hexToBase64(hex: string): string {
	const bytes = Array.from(hex.matchAll(/../gv), ([byte]) => Number.parseInt(byte, 16))
	// eslint-disable-next-line no-restricted-globals -- Uint8Array's toBase64 is not in the ES2025 lib, and uint8array-extras would be a dependency for one 32-byte conversion
	return btoa(String.fromCodePoint(...bytes))
}

async function sign(
	s3: AwsClient,
	env: Env,
	objectUrl: string,
	method: 'GET' | 'PUT',
	uploadConstraints?: { checksumSha256: string; contentLength: number },
): Promise<string> {
	const url = new URL(objectUrl)
	url.searchParams.set('X-Amz-Expires', String(env.EXPIRY))

	// Signing content-length fixes how many bytes the client can PUT with this
	// URL, and x-amz-checksum-sha256 declares the exact expected bytes, enforced
	// by providers that validate checksums on upload. The client must send both
	// headers verbatim; aws4fetch only signs content-length when allHeaders is
	// set.
	//
	// The hash is deliberately not sent as x-amz-content-sha256: aws4fetch would
	// sign that value as the canonical request's payload hash, but a presigned
	// URL's payload hash is the literal UNSIGNED-PAYLOAD, so R2 rejects the
	// signature
	const headers: Record<string, string> =
		uploadConstraints === undefined
			? {}
			: {
					'content-length': String(uploadConstraints.contentLength),
					'x-amz-checksum-sha256': uploadConstraints.checksumSha256,
				}

	const signed = await s3.sign(url.href, {
		aws: { allHeaders: true, signQuery: true },
		headers,
		method,
	})

	return signed.url
}

async function processObject(
	oid: string,
	size: number,
	operation: 'download' | 'upload',
	context: ObjectContext,
): Promise<GitLfsBatchResponseErrorObject | GitLfsBatchResponseObject> {
	const { bucketUrl, env, readOnlyClient, readWriteClient, storagePrefix } = context

	// Uploads only: objects already in storage must stay downloadable even if
	// MAX_UPLOAD_FILE_SIZE is later lowered beneath their size
	if (operation === 'upload' && size > env.MAX_UPLOAD_FILE_SIZE) {
		return {
			error: {
				code: 413,
				message: `File size exceeds the maximum allowed upload size of ${env.MAX_UPLOAD_FILE_SIZE} bytes.`,
			},
			oid,
			size,
		} satisfies GitLfsBatchResponseErrorObject
	}

	const objectUrl = `${bucketUrl}/${storagePrefix}/${oid}`

	// One subrequest per object: existence check for downloads, dedup check for uploads
	let headResponse: Response
	try {
		headResponse = await readOnlyClient.fetch(objectUrl, { method: 'HEAD' })
	} catch (error) {
		// Fetch rejects instead of returning a response when storage can't be
		// reached at all, such as on a dropped connection. Uncaught, that would
		// reject the whole batch as an opaque Worker exception rather than an
		// LFS error, failing objects whose checks succeeded
		//
		// Logged because the batch still answers 200, which leaves no other
		// record of the failure for the operator
		console.error(`Storage check failed for "${storagePrefix}/${oid}":`, error)
		const reason = error instanceof Error ? error.message : String(error)
		return {
			error: {
				code: 502,
				message: `Could not reach storage while checking the object. Try again later. (${reason})`,
			},
			oid,
			size,
		} satisfies GitLfsBatchResponseErrorObject
	}

	// Anything other than "exists" or "missing" is a storage-side failure —
	// don't sign URLs against an unknown state
	if (headResponse.status !== 200 && headResponse.status !== 404) {
		return {
			error: {
				code: 502,
				message: `Storage returned HTTP ${headResponse.status} while checking the object. Try again later.`,
			},
			oid,
			size,
		} satisfies GitLfsBatchResponseErrorObject
	}

	if (operation === 'download') {
		if (headResponse.status === 404) {
			return {
				error: {
					code: 404,
					message: `File not found.`,
				},
				oid,
				size,
			} satisfies GitLfsBatchResponseErrorObject
		}

		const signedUrl = await sign(readOnlyClient, env, objectUrl, 'GET')
		return {
			actions: {
				download: {
					expires_in: env.EXPIRY,
					href: signedUrl,
				},
			},
			authenticated: true,
			oid,
			size,
		} satisfies GitLfsBatchResponseObject
	}

	// Omitting actions tells the client the object is already stored and the
	// upload can be skipped (the spec's dedup mechanism)
	if (headResponse.status === 200 && Number(headResponse.headers.get('content-length')) === size) {
		return {
			authenticated: true,
			oid,
			size,
		} satisfies GitLfsBatchResponseObject
	}

	// The OID is the SHA-256 of the content, so signing it as the expected
	// checksum makes storage content-addressed: only the correct bytes can
	// land at an object's address (on providers that enforce it). S3 checksum
	// headers carry the digest as base64 rather than the OID's hex
	const checksumSha256 = hexToBase64(oid)
	const signedUrl = await sign(readWriteClient, env, objectUrl, 'PUT', {
		checksumSha256,
		contentLength: size,
	})
	// The spec's optional verify action is deliberately absent: with the signed
	// content-length and checksum, storage that enforces checksums (as R2 does)
	// only answers the PUT with a 200 once exactly the expected bytes are
	// stored, so a verify request could only re-check what the upload already
	// proved
	return {
		actions: {
			upload: {
				expires_in: env.EXPIRY,
				// Sent by the client verbatim; must match the signed value
				header: { 'x-amz-checksum-sha256': checksumSha256 },
				href: signedUrl,
			},
		},
		authenticated: true,
		oid,
		size,
	} satisfies GitLfsBatchResponseObject
}
