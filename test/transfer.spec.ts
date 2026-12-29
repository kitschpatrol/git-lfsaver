/* eslint-disable ts/naming-convention -- HTTP header and LFS wire format names are not camelCase */

// eslint-disable-next-line import/no-unresolved
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test'
// eslint-disable-next-line import/no-unresolved
import { env } from 'cloudflare:workers'
import { exportJWK, generateKeyPair, importJWK, SignJWT } from 'jose'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type {
	GitLfsBatchResponse,
	GitLfsBatchResponseErrorObject,
	GitLfsBatchResponseObject,
} from '../src/schemas'
import worker from '../src/index'
import { gitLfsBatchResponseSchema } from '../src/schemas'
import { selfIssuedTokenIssuer } from '../src/self-issued'

const mime = 'application/vnd.git-lfs+json'
const oidA = 'a'.repeat(64)
const oidB = 'b'.repeat(64)
const repositoryId = 12_345_678

// Must match the fake bindings in vitest.config.ts
const bucketOrigin = 'https://test-bucket.example.r2.cloudflarestorage.com'
const readKeyId = 'test-read-key'
const readWriteKeyId = 'test-write-key'

// Unique tokens per request by default so the worker's authorization cache
// doesn't couple tests to each other; pass an explicit token to test caching
let tokenCounter = 0

function patAuthHeader(token?: string): Record<string, string> {
	tokenCounter += 1
	// eslint-disable-next-line no-restricted-globals
	return { Authorization: `Basic ${btoa(`user:${token ?? `test-token-${tokenCounter}`}`)}` }
}

// Key pair for signing test OIDC tokens; the public half is served by the
// mocked GitHub JWKS endpoint
const githubActionsIssuer = 'https://token.actions.githubusercontent.com'
const { privateKey, publicKey } = await generateKeyPair('RS256')
const publicJwk = { ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'test-key' }

// Test-only signing key for self-issued tokens; the public half (the "x"
// value) is bound as SELF_ISSUED_TOKEN_PUBLIC_KEY in vitest.config.ts
const selfIssuedPrivateKey = await importJWK(
	{
		crv: 'Ed25519',
		d: 'USbNlboLqsbcJbElbRsgwgYSnXEO8zthY960m02EJ9Q',
		kty: 'OKP',
		x: 'md403Y-XQZSe0jQscBC8anBx-IQlxvKmSjvV3LbAad0',
	},
	'EdDSA',
)
// Self-issued repos are addressed by a bare single-segment name that is
// deliberately absent from GITHUB_ALLOWED_OWNERS — the signed token alone authorizes
const selfIssuedRepositoryName = 'local-repo'
const selfIssuedStoragePrefix = `self/${selfIssuedRepositoryName}`

// The worker under test runs in the same isolate as the tests, so stubbing
// global fetch intercepts its outbound GitHub and R2 subrequests. Each mock is
// consumed once (unless persistent), unmatched requests throw, and afterEach
// asserts none are left.
type FetchMock = { isPersistent?: boolean; method: string; response: () => Response; url: string }

const pendingMocks: FetchMock[] = []

// Unmatched requests are recorded as well as thrown: the worker answers a
// rejected storage check with a per-object 502, which would otherwise hide a
// stray request from any test that expects that 502
const unexpectedRequests: string[] = []

beforeAll(() => {
	vi.stubGlobal(
		'fetch',
		// eslint-disable-next-line ts/require-await -- Must match fetch's async signature but has nothing to await
		async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const request = new Request(input, init)
			const index = pendingMocks.findIndex(
				(mock) => mock.method === request.method && mock.url === request.url,
			)
			const mock = index === -1 ? undefined : pendingMocks[index]
			if (mock === undefined) {
				const route = `${request.method} ${request.url}`
				unexpectedRequests.push(route)
				throw new Error(`Unexpected fetch: ${route}`)
			}

			if (mock.isPersistent !== true) {
				pendingMocks.splice(index, 1)
			}

			return mock.response()
		},
	)

	// The worker's remote JWK set caches keys after the first fetch, so this
	// mock persists rather than being consumed by whichever test verifies first
	pendingMocks.push({
		isPersistent: true,
		method: 'GET',
		response: () => Response.json({ keys: [publicJwk] }),
		url: `${githubActionsIssuer}/.well-known/jwks`,
	})
})

afterEach(() => {
	vi.restoreAllMocks()

	// Every single-use mocked route registered by a test must have been hit,
	// and the worker must not have requested anything else
	const leftover = pendingMocks.filter((mock) => mock.isPersistent !== true)
	const persistent = pendingMocks.filter((mock) => mock.isPersistent === true)
	pendingMocks.length = 0
	pendingMocks.push(...persistent)
	const unexpected = unexpectedRequests.splice(0)

	if (unexpected.length > 0) {
		throw new Error(`Unexpected fetches: ${unexpected.join(', ')}`)
	}

	if (leftover.length === 0) {
		return
	}

	const routes = leftover.map((mock) => `${mock.method} ${mock.url}`).join(', ')
	throw new Error(`Unconsumed fetch mocks: ${routes}`)
})

afterAll(() => {
	vi.unstubAllGlobals()
})

function mockGitHubRepository(
	permissions?: { pull: boolean; push: boolean },
	// The owner GitHub resolves after following redirects, which may differ
	// from the owner in the request path after a rename or transfer
	owner = 'kitschpatrol',
): void {
	pendingMocks.push({
		method: 'GET',
		response: () =>
			Response.json({
				full_name: `${owner}/repo`,
				id: repositoryId,
				owner: { login: owner },
				permissions,
			}),
		url: 'https://api.github.com/repos/kitschpatrol/repo',
	})
}

type GitHubErrorOptions = { headers?: Record<string, string>; message?: string }

function mockGitHubError(
	status: number,
	{ headers, message = 'GitHub error' }: GitHubErrorOptions = {},
): void {
	pendingMocks.push({
		method: 'GET',
		response: () => Response.json({ message }, { headers, status }),
		url: 'https://api.github.com/repos/kitschpatrol/repo',
	})
}

function mockObjectHead(
	oid: string,
	status: number,
	contentLength = 0,
	storagePrefix = `github.com/${repositoryId}`,
): void {
	pendingMocks.push({
		method: 'HEAD',
		response: () =>
			new Response(undefined, {
				headers: { 'content-length': String(contentLength) },
				status,
			}),
		url: `${bucketOrigin}/${storagePrefix}/${oid}`,
	})
}

async function signOidcToken(
	options: {
		audience?: string
		claims?: Record<string, unknown>
		expiresAt?: number | string
		issuer?: string
	} = {},
): Promise<string> {
	return new SignJWT({
		repository: 'kitschpatrol/repo',
		repository_id: String(repositoryId),
		...options.claims,
	})
		.setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
		.setIssuer(options.issuer ?? githubActionsIssuer)
		.setAudience(options.audience ?? 'example.com')
		.setIssuedAt()
		.setExpirationTime(options.expiresAt ?? '5m')
		.sign(privateKey)
}

function oidcAuthHeader(token: string): Record<string, string> {
	// eslint-disable-next-line no-restricted-globals
	return { Authorization: `Basic ${btoa(`oidc:${token}`)}` }
}

async function signSelfIssuedToken(
	options: {
		audience?: string
		claims?: Record<string, unknown>
		expiresAt?: number | string
		key?: Awaited<ReturnType<typeof importJWK>>
		omitExpiry?: boolean
	} = {},
): Promise<string> {
	const jwt = new SignJWT({
		pull: true,
		push: true,
		repo: selfIssuedRepositoryName,
		...options.claims,
	})
		.setProtectedHeader({ alg: 'EdDSA' })
		.setIssuer(selfIssuedTokenIssuer)
		.setAudience(options.audience ?? 'example.com')
		.setIssuedAt()

	if (options.omitExpiry !== true) {
		jwt.setExpirationTime(options.expiresAt ?? '5m')
	}

	return jwt.sign(options.key ?? selfIssuedPrivateKey)
}

async function post(
	path: string,
	body: unknown,
	headers: Record<string, string> = patAuthHeader(),
): Promise<Response> {
	return send(path, body, headers, env)
}

/**
 * Posts to the worker with the given bindings. An undefined binding stands in
 * for an unset secret.
 */
async function send(
	path: string,
	body: unknown,
	headers: Record<string, string>,
	bindings: Partial<Record<keyof typeof env, unknown>>,
): Promise<Response> {
	const request = new Request<unknown, IncomingRequestCfProperties>(`https://example.com${path}`, {
		body: JSON.stringify(body),
		headers: { Accept: mime, 'Content-Type': mime, ...headers },
		method: 'POST',
	})
	const context = createExecutionContext()
	// Cast because tests deliberately pass bindings the declared types rule out
	const response = await worker.fetch(request, bindings as typeof env, context)
	await waitOnExecutionContext(context)
	return response
}

async function postBatch(
	operation: 'download' | 'upload',
	objects: Array<{ oid: string; size: number }>,
	headers?: Record<string, string>,
): Promise<Response> {
	return post('/kitschpatrol/repo/objects/batch', { objects, operation }, headers)
}

async function postSelfBatch(
	operation: 'download' | 'upload',
	objects: Array<{ oid: string; size: number }>,
	headers?: Record<string, string>,
): Promise<Response> {
	return post(`/${selfIssuedRepositoryName}/objects/batch`, { objects, operation }, headers)
}

async function parseBatchResponse(response: Response): Promise<GitLfsBatchResponse> {
	return gitLfsBatchResponseSchema.parse(await response.json())
}

function getSuccessObject(response: GitLfsBatchResponse, oid = oidA): GitLfsBatchResponseObject {
	const object = response.objects.find((entry) => entry.oid === oid)
	if (object === undefined || 'error' in object) {
		throw new Error(`Expected success object for oid ${oid}`)
	}

	return object
}

function getErrorObject(
	response: GitLfsBatchResponse,
	oid: string,
): GitLfsBatchResponseErrorObject {
	const object = response.objects.find((entry) => entry.oid === oid)
	if (object === undefined || !('error' in object)) {
		throw new Error(`Expected error object for oid ${oid}`)
	}

	return object
}

describe('permission matrix', () => {
	it('allows download with pull permission', async () => {
		mockGitHubRepository({ pull: true, push: false })
		mockObjectHead(oidA, 200, 8)
		const response = await postBatch('download', [{ oid: oidA, size: 8 }])
		expect(response.status).toBe(200)
	})

	it('denies download without pull permission', async () => {
		mockGitHubRepository({ pull: false, push: false })
		const response = await postBatch('download', [{ oid: oidA, size: 8 }])
		expect(response.status).toBe(403)
	})

	it('allows upload with push permission', async () => {
		mockGitHubRepository({ pull: true, push: true })
		mockObjectHead(oidA, 404)
		const response = await postBatch('upload', [{ oid: oidA, size: 8 }])
		expect(response.status).toBe(200)
	})

	it('denies upload without push permission', async () => {
		mockGitHubRepository({ pull: true, push: false })
		const response = await postBatch('upload', [{ oid: oidA, size: 8 }])
		expect(response.status).toBe(403)
	})

	it('denies access when GitHub omits permissions', async () => {
		mockGitHubRepository()
		const response = await postBatch('download', [{ oid: oidA, size: 8 }])
		expect(response.status).toBe(403)
	})

	it('returns 401 with LFS-Authenticate when GitHub rejects the token', async () => {
		mockGitHubError(401)
		const response = await postBatch('download', [{ oid: oidA, size: 8 }])
		expect(response.status).toBe(401)
		expect(response.headers.get('LFS-Authenticate')).toBe('Basic realm="Git LFS"')
	})

	it('returns 404 when the repository is not found', async () => {
		mockGitHubError(404)
		const response = await postBatch('download', [{ oid: oidA, size: 8 }])
		expect(response.status).toBe(404)
	})

	it('returns 403 when GitHub refuses the lookup for a reason other than a rate limit', async () => {
		mockGitHubError(403, { headers: { 'X-RateLimit-Remaining': '4999' } })
		const response = await postBatch('download', [{ oid: oidA, size: 8 }])
		expect(response.status).toBe(403)
	})

	it.each<{ options: GitHubErrorOptions; reason: string }>([
		{ options: { headers: { 'X-RateLimit-Remaining': '0' } }, reason: 'an exhausted quota' },
		{ options: { headers: { 'Retry-After': '60' } }, reason: 'a Retry-After header' },
		{
			options: { message: 'You have exceeded a secondary rate limit.' },
			reason: 'a secondary rate limit message',
		},
	])('returns 429 when GitHub sends 403 with $reason', async ({ options }) => {
		mockGitHubError(403, options)
		const response = await postBatch('download', [{ oid: oidA, size: 8 }])
		expect(response.status).toBe(429)
	})

	it('returns 429 without Retry-After when GitHub gives no delay', async () => {
		mockGitHubError(429)
		const response = await postBatch('download', [{ oid: oidA, size: 8 }])
		expect(response.status).toBe(429)
		expect(response.headers.has('Retry-After')).toBe(false)
	})

	it("passes GitHub's Retry-After on to the client", async () => {
		mockGitHubError(429, { headers: { 'Retry-After': '60' } })
		const response = await postBatch('download', [{ oid: oidA, size: 8 }])
		expect(response.status).toBe(429)
		expect(response.headers.get('Retry-After')).toBe('60')
	})

	it.each([
		{ mock: () => Response.json({}, { status: 503 }), reason: 'returns a server error' },
		{ mock: () => Response.json({}), reason: 'returns something other than a repository' },
		{
			mock() {
				throw new TypeError('Network connection lost.')
			},
			reason: 'cannot be reached',
		},
	])('returns 502 when GitHub $reason', async ({ mock }) => {
		const logged = vi.spyOn(console, 'error').mockReturnValue()
		pendingMocks.push({
			method: 'GET',
			response: mock,
			url: 'https://api.github.com/repos/kitschpatrol/repo',
		})
		const response = await postBatch('download', [{ oid: oidA, size: 8 }])
		expect(response.status).toBe(502)
		expect(logged).toHaveBeenCalledOnce()
	})
})

describe('resolved owner allowlist', () => {
	it('rejects a repo transferred out of the allowlist despite the redirect', async () => {
		// The path's owner passes the allowlist, but GitHub's redirect resolves
		// to an owner that doesn't — the transferred repo must not retain access
		mockGitHubRepository({ pull: true, push: true }, 'new-owner')
		const response = await postBatch('download', [{ oid: oidA, size: 8 }])
		expect(response.status).toBe(403)
	})
})

describe('download batch', () => {
	it('signs a download URL for a stored object', async () => {
		mockGitHubRepository({ pull: true, push: false })
		mockObjectHead(oidA, 200, 8)
		const response = await postBatch('download', [{ oid: oidA, size: 8 }])
		expect(response.status).toBe(200)
		expect(response.headers.get('Content-Type')).toContain(mime)

		const body = await parseBatchResponse(response)
		expect(body.transfer).toBe('basic')
		expect(body.hash_algo).toBe('sha256')

		const object = getSuccessObject(body)
		expect(object.authenticated).toBe(true)
		const download = object.actions?.download
		if (download === undefined) {
			throw new Error('Expected download action')
		}

		expect(download.expires_in).toBe(env.EXPIRY)
		const url = new URL(download.href)
		expect(url.origin).toBe(bucketOrigin)
		expect(url.pathname).toBe(`/github.com/${repositoryId}/${oidA}`)
		expect(url.searchParams.get('X-Amz-Expires')).toBe(String(env.EXPIRY))
		expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('host')
		expect(url.searchParams.get('X-Amz-Credential')?.startsWith(`${readKeyId}/`)).toBe(true)
		expect(url.searchParams.get('X-Amz-Signature')).toBeTruthy()
	})

	it('returns a per-object 404 for missing objects', async () => {
		mockGitHubRepository({ pull: true, push: false })
		mockObjectHead(oidA, 404)
		const response = await postBatch('download', [{ oid: oidA, size: 8 }])
		expect(response.status).toBe(200)
		const body = await parseBatchResponse(response)
		expect(getErrorObject(body, oidA).error.code).toBe(404)
	})

	it('handles mixed batches of stored and missing objects', async () => {
		mockGitHubRepository({ pull: true, push: false })
		mockObjectHead(oidA, 200, 8)
		mockObjectHead(oidB, 404)
		const response = await postBatch('download', [
			{ oid: oidA, size: 8 },
			{ oid: oidB, size: 16 },
		])
		const body = await parseBatchResponse(response)
		expect(getSuccessObject(body).actions?.download).toBeDefined()
		expect(getErrorObject(body, oidB).error.code).toBe(404)
	})

	it('returns a per-object 502 instead of signing when storage errors', async () => {
		mockGitHubRepository({ pull: true, push: false })
		mockObjectHead(oidA, 500)
		const response = await postBatch('download', [{ oid: oidA, size: 8 }])
		expect(response.status).toBe(200)
		const body = await parseBatchResponse(response)
		expect(getErrorObject(body, oidA).error.code).toBe(502)
	})

	it('returns a per-object 502 when storage cannot be reached', async () => {
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
		mockGitHubRepository({ pull: true, push: false })
		pendingMocks.push({
			method: 'HEAD',
			response() {
				throw new TypeError('Network connection lost.')
			},
			url: `${bucketOrigin}/github.com/${repositoryId}/${oidA}`,
		})
		mockObjectHead(oidB, 200, 16)
		const response = await postBatch('download', [
			{ oid: oidA, size: 8 },
			{ oid: oidB, size: 16 },
		])
		expect(response.status).toBe(200)
		const body = await parseBatchResponse(response)

		const { error } = getErrorObject(body, oidA)
		expect(error.code).toBe(502)
		expect(error.message).toContain('Network connection lost.')
		// The failure stays with its own object instead of failing the batch
		expect(getSuccessObject(body, oidB).actions?.download).toBeDefined()
		// The batch answers 200, so the log is the operator's only record
		expect(consoleError).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining(oidA),
			expect.objectContaining({ message: 'Network connection lost.' }),
		)
	})

	it('signs downloads for stored objects larger than MAX_UPLOAD_FILE_SIZE', async () => {
		// The size cap applies to uploads only: lowering MAX_UPLOAD_FILE_SIZE
		// must not strand objects already in storage
		mockGitHubRepository({ pull: true, push: false })
		const oversize = env.MAX_UPLOAD_FILE_SIZE + 1
		mockObjectHead(oidA, 200, oversize)
		const response = await postBatch('download', [{ oid: oidA, size: oversize }])
		expect(response.status).toBe(200)
		const body = await parseBatchResponse(response)
		expect(getSuccessObject(body).actions?.download).toBeDefined()
	})
})

describe('upload batch', () => {
	it('signs an upload URL with the size and checksum constrained', async () => {
		mockGitHubRepository({ pull: true, push: true })
		mockObjectHead(oidA, 404)
		const response = await postBatch('upload', [{ oid: oidA, size: 8 }])
		const body = await parseBatchResponse(response)

		const object = getSuccessObject(body)
		const upload = object.actions?.upload
		if (upload === undefined) {
			throw new Error('Expected upload action')
		}

		const url = new URL(upload.href)
		expect(url.origin).toBe(bucketOrigin)
		expect(url.pathname).toBe(`/github.com/${repositoryId}/${oidA}`)
		// Content-length fixes the PUT's size and the signed checksum pins its
		// bytes to the OID. Signing x-amz-content-sha256 instead would make R2
		// reject the presigned URL's signature
		expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe(
			'content-length;host;x-amz-checksum-sha256',
		)
		expect(url.searchParams.get('X-Amz-Credential')?.startsWith(`${readWriteKeyId}/`)).toBe(true)
		// The client must send the signed checksum header verbatim: the OID's
		// bytes (all 0xaa) in base64
		expect(upload.header).toEqual({
			// cspell:disable-next-line -- base64 digest, not a word
			'x-amz-checksum-sha256': 'qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqo=',
		})
	})

	it('re-encodes the hex OID as the base64 checksum the client must send', async () => {
		// SHA-256 of zero bytes, a known digest in both encodings
		const emptyContentOid = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
		mockGitHubRepository({ pull: true, push: true })
		mockObjectHead(emptyContentOid, 404)
		const response = await postBatch('upload', [{ oid: emptyContentOid, size: 0 }])
		const object = getSuccessObject(await parseBatchResponse(response), emptyContentOid)

		expect(object.actions?.upload?.header).toEqual({
			'x-amz-checksum-sha256': '47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
		})
	})

	it('returns only an upload action, marked authenticated', async () => {
		mockGitHubRepository({ pull: true, push: true })
		mockObjectHead(oidA, 404)
		const response = await postBatch('upload', [{ oid: oidA, size: 8 }])
		const object = getSuccessObject(await parseBatchResponse(response))

		// The presigned URL carries its own authorization, so the client must
		// send it without credentials. There is no verify action: the signed
		// upload already proves what was stored
		expect(object.authenticated).toBe(true)
		expect(Object.keys(object.actions ?? {})).toEqual(['upload'])
	})

	it('omits actions for objects already stored with a matching size', async () => {
		mockGitHubRepository({ pull: true, push: true })
		mockObjectHead(oidA, 200, 8)
		const response = await postBatch('upload', [{ oid: oidA, size: 8 }])
		const body = await parseBatchResponse(response)
		expect(getSuccessObject(body).actions).toBeUndefined()
	})

	it('re-signs an upload when the stored size differs', async () => {
		mockGitHubRepository({ pull: true, push: true })
		mockObjectHead(oidA, 200, 4)
		const response = await postBatch('upload', [{ oid: oidA, size: 8 }])
		const body = await parseBatchResponse(response)
		expect(getSuccessObject(body).actions?.upload).toBeDefined()
	})

	it('returns a per-object 413 for oversize objects', async () => {
		mockGitHubRepository({ pull: true, push: true })
		const response = await postBatch('upload', [{ oid: oidA, size: env.MAX_UPLOAD_FILE_SIZE + 1 }])
		const body = await parseBatchResponse(response)
		expect(getErrorObject(body, oidA).error.code).toBe(413)
	})

	it('returns a per-object 502 instead of signing when storage errors', async () => {
		mockGitHubRepository({ pull: true, push: true })
		mockObjectHead(oidA, 503)
		const response = await postBatch('upload', [{ oid: oidA, size: 8 }])
		const body = await parseBatchResponse(response)
		expect(getErrorObject(body, oidA).error.code).toBe(502)
	})

	it('returns a per-object 502 instead of signing when storage cannot be reached', async () => {
		// Silences the worker's log of the failure
		vi.spyOn(console, 'error').mockImplementation(() => undefined)
		mockGitHubRepository({ pull: true, push: true })
		pendingMocks.push({
			method: 'HEAD',
			response() {
				throw new TypeError('Network connection lost.')
			},
			url: `${bucketOrigin}/github.com/${repositoryId}/${oidA}`,
		})
		mockObjectHead(oidB, 404)
		const response = await postBatch('upload', [
			{ oid: oidA, size: 8 },
			{ oid: oidB, size: 16 },
		])
		expect(response.status).toBe(200)
		const body = await parseBatchResponse(response)

		// An unknown storage state must not be treated as "missing" and signed
		expect(getErrorObject(body, oidA).error.code).toBe(502)
		expect(getSuccessObject(body, oidB).actions?.upload).toBeDefined()
	})
})

describe('storage configuration', () => {
	const batchPath = '/kitschpatrol/repo/objects/batch'
	const downloadBody = { objects: [{ oid: oidA, size: 8 }], operation: 'download' }

	it('keeps the path of S3_BUCKET_URL for checks and signed URLs', async () => {
		// A path-style endpoint under a path prefix, as Wrangler's local R2
		// emulator serves it
		const bucketUrl = 'http://127.0.0.1:8787/cdn-cgi/local/r2/s3/local-bucket'
		const objectUrl = `${bucketUrl}/github.com/${repositoryId}/${oidA}`
		mockGitHubRepository({ pull: true, push: false })
		pendingMocks.push({
			method: 'HEAD',
			response: () => new Response(undefined, { headers: { 'content-length': '8' } }),
			url: objectUrl,
		})

		// The trailing slash must be normalized away
		const response = await send(batchPath, downloadBody, patAuthHeader(), {
			...env,
			S3_BUCKET_URL: `${bucketUrl}/`,
		})
		expect(response.status).toBe(200)

		const href = getSuccessObject(await parseBatchResponse(response)).actions?.download?.href
		const url = new URL(href ?? '')
		expect(`${url.origin}${url.pathname}`).toBe(objectUrl)
		// The service can't be inferred from this hostname, so it must be stated
		expect(url.searchParams.get('X-Amz-Credential')).toContain('/s3/aws4_request')
	})

	it('returns 500 when no bucket is configured', async () => {
		mockGitHubRepository({ pull: true, push: false })
		const response = await send(batchPath, downloadBody, patAuthHeader(), {
			...env,
			S3_BUCKET_URL: undefined,
		})
		expect(response.status).toBe(500)
	})

	it.each([
		'',
		'not a url',
		'ftp://bucket.example.com',
		'https://bucket.example.com/?versionId=1',
		'https://bucket.example.com/#fragment',
	])('returns 500 when S3_BUCKET_URL is "%s"', async (bucketUrl) => {
		mockGitHubRepository({ pull: true, push: false })
		const response = await send(batchPath, downloadBody, patAuthHeader(), {
			...env,
			S3_BUCKET_URL: bucketUrl,
		})
		expect(response.status).toBe(500)
		const body = z.object({ message: z.string() }).parse(await response.json())
		expect(body.message).toContain('S3_BUCKET_URL')
	})

	it.each([
		'S3_READ_KEY_ID',
		'S3_READ_SECRET_KEY',
		'S3_READ_WRITE_KEY_ID',
		'S3_READ_WRITE_SECRET_KEY',
	] as const)('returns 500 naming %s when it is unset', async (secretName) => {
		mockGitHubRepository({ pull: true, push: false })
		const response = await send(batchPath, downloadBody, patAuthHeader(), {
			...env,
			[secretName]: undefined,
		})
		expect(response.status).toBe(500)
		expect(response.headers.get('Content-Type')).toContain(mime)
		const body = z.object({ message: z.string() }).parse(await response.json())
		expect(body.message).toContain(secretName)
	})

	it('returns 500 when a storage key secret is empty', async () => {
		// An empty key can still sign a request, which storage would only
		// reject later as an unexplained per-object failure
		mockGitHubRepository({ pull: true, push: false })
		const response = await send(batchPath, downloadBody, patAuthHeader(), {
			...env,
			S3_READ_SECRET_KEY: '',
		})
		expect(response.status).toBe(500)
		const body = z.object({ message: z.string() }).parse(await response.json())
		expect(body.message).toContain('S3_READ_SECRET_KEY')
	})

	it('names only the storage key secrets that are missing', async () => {
		mockGitHubRepository({ pull: true, push: false })
		const response = await send(batchPath, downloadBody, patAuthHeader(), {
			...env,
			S3_READ_KEY_ID: undefined,
			S3_READ_WRITE_SECRET_KEY: undefined,
		})
		expect(response.status).toBe(500)
		const body = z.object({ message: z.string() }).parse(await response.json())
		expect(body.message).toContain('S3_READ_KEY_ID')
		expect(body.message).toContain('S3_READ_WRITE_SECRET_KEY')
		expect(body.message).not.toContain('S3_READ_SECRET_KEY')
		expect(body.message).not.toContain('S3_READ_WRITE_KEY_ID')
	})
})

describe('authorization cache', () => {
	it('reuses a cached authorization instead of calling GitHub again', async () => {
		const headers = patAuthHeader('reused-token')
		// A single GitHub response is mocked for two batches: a second API
		// call would throw on the unmatched fetch
		mockGitHubRepository({ pull: true, push: false })
		mockObjectHead(oidA, 200, 8)
		mockObjectHead(oidA, 200, 8)

		const first = await postBatch('download', [{ oid: oidA, size: 8 }], headers)
		expect(first.status).toBe(200)

		const second = await postBatch('download', [{ oid: oidA, size: 8 }], headers)
		expect(second.status).toBe(200)
	})

	it('applies cached permissions to later operations', async () => {
		const headers = patAuthHeader('pull-only-token')
		mockGitHubRepository({ pull: true, push: false })
		mockObjectHead(oidA, 200, 8)

		const download = await postBatch('download', [{ oid: oidA, size: 8 }], headers)
		expect(download.status).toBe(200)

		// The upload denial comes from the cached permissions, not GitHub
		const upload = await postBatch('upload', [{ oid: oidA, size: 8 }], headers)
		expect(upload.status).toBe(403)
	})
})

describe('github actions oidc authentication', () => {
	it('allows downloads with a valid token and no GitHub API call', async () => {
		// No GitHub API mock is registered: an unexpected call would throw
		mockObjectHead(oidA, 200, 8)
		const token = await signOidcToken()
		const response = await postBatch('download', [{ oid: oidA, size: 8 }], oidcAuthHeader(token))
		expect(response.status).toBe(200)
		const body = await parseBatchResponse(response)
		expect(getSuccessObject(body).actions?.download).toBeDefined()
	})

	it('rejects uploads', async () => {
		const token = await signOidcToken()
		const response = await postBatch('upload', [{ oid: oidA, size: 8 }], oidcAuthHeader(token))
		expect(response.status).toBe(403)
	})

	it('rejects tokens issued for a different repository', async () => {
		const token = await signOidcToken({ claims: { repository: 'kitschpatrol/other' } })
		const response = await postBatch('download', [{ oid: oidA, size: 8 }], oidcAuthHeader(token))
		expect(response.status).toBe(403)
	})

	it('rejects tokens with the wrong audience', async () => {
		const token = await signOidcToken({ audience: 'https://github.com/kitschpatrol' })
		const response = await postBatch('download', [{ oid: oidA, size: 8 }], oidcAuthHeader(token))
		expect(response.status).toBe(401)
	})

	it('rejects expired tokens', async () => {
		const token = await signOidcToken({ expiresAt: Math.floor(Date.now() / 1000) - 3600 })
		const response = await postBatch('download', [{ oid: oidA, size: 8 }], oidcAuthHeader(token))
		expect(response.status).toBe(401)
	})

	it('rejects tokens from an unexpected issuer', async () => {
		const token = await signOidcToken({ issuer: 'https://evil.example.com' })
		const response = await postBatch('download', [{ oid: oidA, size: 8 }], oidcAuthHeader(token))
		expect(response.status).toBe(401)
	})

	it.each([
		{ mock: () => new Response(undefined, { status: 503 }), reason: 'return an error' },
		{ mock: () => Response.json({ message: 'Not a key set' }), reason: 'are malformed' },
		{
			mock() {
				throw new TypeError('Network connection lost.')
			},
			reason: 'cannot be reached',
		},
	])('returns 502 rather than blaming the token when the keys $reason', async ({ mock }) => {
		const logged = vi.spyOn(console, 'error').mockReturnValue()
		// The worker caches the keys per module instance, so test a fresh one
		vi.resetModules()
		const { default: freshWorker } = await import('../src/index')
		const keysUrl = `${githubActionsIssuer}/.well-known/jwks`
		pendingMocks.unshift({ method: 'GET', response: mock, url: keysUrl })

		const request = new Request<unknown, IncomingRequestCfProperties>(
			'https://example.com/kitschpatrol/repo/objects/batch',
			{
				body: JSON.stringify({ objects: [{ oid: oidA, size: 8 }], operation: 'download' }),
				headers: {
					Accept: mime,
					'Content-Type': mime,
					...oidcAuthHeader(await signOidcToken()),
				},
				method: 'POST',
			},
		)
		const response = await freshWorker.fetch(request, env, createExecutionContext())
		expect(response.status).toBe(502)
		expect(logged).toHaveBeenCalledOnce()
	})

	it('rejects tokens missing a repository_id claim', async () => {
		const token = await signOidcToken({ claims: { repository_id: undefined } })
		const response = await postBatch('download', [{ oid: oidA, size: 8 }], oidcAuthHeader(token))
		expect(response.status).toBe(403)
	})

	it('rejects malformed tokens that only look like JWTs', async () => {
		const response = await postBatch(
			'download',
			[{ oid: oidA, size: 8 }],
			oidcAuthHeader('eyJhbGciOiJSUzI1NiJ9.e30.bm90LWEtcmVhbC1zaWduYXR1cmU'),
		)
		expect(response.status).toBe(401)
		expect(response.headers.get('LFS-Authenticate')).toBe('Basic realm="Git LFS"')
	})
})

describe('self-issued token authentication', () => {
	it('allows downloads with a pull token and no external auth call', async () => {
		// No GitHub API or JWKS mock is registered: an unexpected call would throw
		mockObjectHead(oidA, 200, 8, selfIssuedStoragePrefix)
		const token = await signSelfIssuedToken({ claims: { push: false } })
		const response = await postSelfBatch(
			'download',
			[{ oid: oidA, size: 8 }],
			oidcAuthHeader(token),
		)
		expect(response.status).toBe(200)

		const body = await parseBatchResponse(response)
		const download = getSuccessObject(body).actions?.download
		if (download === undefined) {
			throw new Error('Expected download action')
		}

		// Objects live under a "self/" prefix that can never collide with the
		// numeric GitHub repo IDs
		expect(new URL(download.href).pathname).toBe(`/${selfIssuedStoragePrefix}/${oidA}`)
	})

	it('allows uploads with a push token', async () => {
		mockObjectHead(oidA, 404, 0, selfIssuedStoragePrefix)
		const token = await signSelfIssuedToken({ claims: { pull: false } })
		const response = await postSelfBatch('upload', [{ oid: oidA, size: 8 }], oidcAuthHeader(token))
		expect(response.status).toBe(200)

		const body = await parseBatchResponse(response)
		const object = getSuccessObject(body)
		const upload = object.actions?.upload
		if (upload === undefined) {
			throw new Error('Expected upload action')
		}

		expect(new URL(upload.href).pathname).toBe(`/${selfIssuedStoragePrefix}/${oidA}`)
	})

	it('denies uploads with a pull-only token', async () => {
		const token = await signSelfIssuedToken({ claims: { push: false } })
		const response = await postSelfBatch('upload', [{ oid: oidA, size: 8 }], oidcAuthHeader(token))
		expect(response.status).toBe(403)
	})

	it('denies downloads with a push-only token', async () => {
		const token = await signSelfIssuedToken({ claims: { pull: false } })
		const response = await postSelfBatch(
			'download',
			[{ oid: oidA, size: 8 }],
			oidcAuthHeader(token),
		)
		expect(response.status).toBe(403)
	})

	it('rejects tokens issued for a different repository', async () => {
		const token = await signSelfIssuedToken({ claims: { repo: 'other-repo' } })
		const response = await postSelfBatch(
			'download',
			[{ oid: oidA, size: 8 }],
			oidcAuthHeader(token),
		)
		expect(response.status).toBe(403)
	})

	it('matches the repo claim case-insensitively and lowercases the storage prefix', async () => {
		mockObjectHead(oidA, 200, 8, selfIssuedStoragePrefix)
		const token = await signSelfIssuedToken({ claims: { repo: 'Local-Repo' } })
		const response = await postSelfBatch(
			'download',
			[{ oid: oidA, size: 8 }],
			oidcAuthHeader(token),
		)
		expect(response.status).toBe(200)
	})

	it('rejects tokens missing permission claims', async () => {
		const token = await signSelfIssuedToken({ claims: { pull: undefined, push: undefined } })
		const response = await postSelfBatch(
			'download',
			[{ oid: oidA, size: 8 }],
			oidcAuthHeader(token),
		)
		expect(response.status).toBe(403)
	})

	it('rejects repo claims that are not safe storage paths', async () => {
		const token = await signSelfIssuedToken({ claims: { repo: '../12345' } })
		const response = await postSelfBatch(
			'download',
			[{ oid: oidA, size: 8 }],
			oidcAuthHeader(token),
		)
		expect(response.status).toBe(403)
	})

	it('rejects expired tokens', async () => {
		const token = await signSelfIssuedToken({ expiresAt: Math.floor(Date.now() / 1000) - 3600 })
		const response = await postSelfBatch(
			'download',
			[{ oid: oidA, size: 8 }],
			oidcAuthHeader(token),
		)
		expect(response.status).toBe(401)
	})

	it('rejects tokens without an expiry', async () => {
		const token = await signSelfIssuedToken({ omitExpiry: true })
		const response = await postSelfBatch(
			'download',
			[{ oid: oidA, size: 8 }],
			oidcAuthHeader(token),
		)
		expect(response.status).toBe(401)
	})

	it('rejects tokens with the wrong audience', async () => {
		const token = await signSelfIssuedToken({ audience: 'lfs.elsewhere.com' })
		const response = await postSelfBatch(
			'download',
			[{ oid: oidA, size: 8 }],
			oidcAuthHeader(token),
		)
		expect(response.status).toBe(401)
	})

	it('rejects tokens signed with a different key', async () => {
		const { privateKey: otherKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' })
		const token = await signSelfIssuedToken({ key: otherKey })
		const response = await postSelfBatch(
			'download',
			[{ oid: oidA, size: 8 }],
			oidcAuthHeader(token),
		)
		expect(response.status).toBe(401)
	})

	it('rejects GitHub credentials on single-segment paths', async () => {
		// A PAT can never reach the GitHub API through a self-issued path
		const response = await postSelfBatch('download', [{ oid: oidA, size: 8 }], patAuthHeader())
		expect(response.status).toBe(401)
		expect(response.headers.get('LFS-Authenticate')).toBe('Basic realm="Git LFS"')
	})

	it('rejects tokens without a GitHub grant on owner-qualified GitHub paths', async () => {
		const token = await signSelfIssuedToken()
		const response = await postBatch('download', [{ oid: oidA, size: 8 }], oidcAuthHeader(token))
		expect(response.status).toBe(403)
	})

	it('rejects tokens when no public key is configured', async () => {
		const token = await signSelfIssuedToken()
		const request = new Request<unknown, IncomingRequestCfProperties>(
			`https://example.com/${selfIssuedRepositoryName}/objects/batch`,
			{
				body: JSON.stringify({ objects: [{ oid: oidA, size: 8 }], operation: 'download' }),
				headers: { Accept: mime, 'Content-Type': mime, ...oidcAuthHeader(token) },
				method: 'POST',
			},
		)
		const context = createExecutionContext()
		const response = await worker.fetch(
			request,
			{ ...env, SELF_ISSUED_TOKEN_PUBLIC_KEY: '' },
			context,
		)
		await waitOnExecutionContext(context)
		expect(response.status).toBe(401)
	})
})

describe('self-issued github grant authentication', () => {
	// An explicit grant carries the GitHub repo's numeric ID and is presented
	// on the same owner-qualified URL every other collaborator uses
	const grantClaims = { github_repo_id: repositoryId, repo: 'kitschpatrol/repo' }

	it('allows downloads from the GitHub storage prefix with no GitHub API call', async () => {
		// No GitHub API mock is registered: an unexpected call would throw
		mockObjectHead(oidA, 200, 8)
		const token = await signSelfIssuedToken({ claims: grantClaims })
		const response = await postBatch('download', [{ oid: oidA, size: 8 }], oidcAuthHeader(token))
		expect(response.status).toBe(200)

		const body = await parseBatchResponse(response)
		const download = getSuccessObject(body).actions?.download
		if (download === undefined) {
			throw new Error('Expected download action')
		}

		// Same numeric prefix the PAT and OIDC paths resolve — shared storage
		expect(new URL(download.href).pathname).toBe(`/github.com/${repositoryId}/${oidA}`)
	})

	it('allows uploads with a push grant', async () => {
		mockObjectHead(oidA, 404)
		const token = await signSelfIssuedToken({ claims: { ...grantClaims, pull: false } })
		const response = await postBatch('upload', [{ oid: oidA, size: 8 }], oidcAuthHeader(token))
		expect(response.status).toBe(200)

		const body = await parseBatchResponse(response)
		expect(getSuccessObject(body).actions?.upload).toBeDefined()
	})

	it('denies operations the grant does not include', async () => {
		const token = await signSelfIssuedToken({ claims: { ...grantClaims, push: false } })
		const response = await postBatch('upload', [{ oid: oidA, size: 8 }], oidcAuthHeader(token))
		expect(response.status).toBe(403)
	})

	it('rejects grants presented for a different repository path', async () => {
		const token = await signSelfIssuedToken({
			claims: { ...grantClaims, repo: 'kitschpatrol/other' },
		})
		const response = await postBatch('download', [{ oid: oidA, size: 8 }], oidcAuthHeader(token))
		expect(response.status).toBe(403)
	})

	it('rejects grants with a malformed repo ID', async () => {
		const token = await signSelfIssuedToken({
			claims: { ...grantClaims, github_repo_id: 'not-a-number' },
		})
		const response = await postBatch('download', [{ oid: oidA, size: 8 }], oidcAuthHeader(token))
		expect(response.status).toBe(403)
	})

	it('rejects grants on single-segment paths', async () => {
		// A grant's owner-qualified repo claim can never match a bare name
		const token = await signSelfIssuedToken({ claims: grantClaims })
		const response = await postSelfBatch(
			'download',
			[{ oid: oidA, size: 8 }],
			oidcAuthHeader(token),
		)
		expect(response.status).toBe(403)
	})

	it('still enforces the owner allowlist before token verification', async () => {
		const token = await signSelfIssuedToken({ claims: { ...grantClaims, repo: 'attacker/repo' } })
		const response = await post(
			'/attacker/repo/objects/batch',
			{ objects: [{ oid: oidA, size: 8 }], operation: 'download' },
			oidcAuthHeader(token),
		)
		expect(response.status).toBe(403)
	})
})

describe('anonymous public repo downloads', () => {
	// Each test uses a distinct repo name: the anonymous authorization cache is
	// keyed by repo (not credential), so reuse would couple tests

	function mockPublicRepository(repositoryName: string, id: number, owner = 'kitschpatrol'): void {
		pendingMocks.push({
			method: 'GET',
			response: () =>
				Response.json({ full_name: `${owner}/${repositoryName}`, id, owner: { login: owner } }),
			url: `https://api.github.com/repos/kitschpatrol/${repositoryName}`,
		})
	}

	function mockPublicRepositoryError(repositoryName: string, status: number): void {
		pendingMocks.push({
			method: 'GET',
			response: () => Response.json({ message: 'GitHub error' }, { status }),
			url: `https://api.github.com/repos/kitschpatrol/${repositoryName}`,
		})
	}

	async function postAnonymous(
		repositoryName: string,
		operation: 'download' | 'upload',
	): Promise<Response> {
		// Empty headers omit the default PAT Authorization header
		return post(
			`/kitschpatrol/${repositoryName}/objects/batch`,
			{ objects: [{ oid: oidA, size: 8 }], operation },
			{},
		)
	}

	it('allows downloads from public repos with no credential', async () => {
		mockPublicRepository('anon-public', 111)
		mockObjectHead(oidA, 200, 8, 'github.com/111')
		const response = await postAnonymous('anon-public', 'download')
		expect(response.status).toBe(200)

		const body = await parseBatchResponse(response)
		const download = getSuccessObject(body).actions?.download
		if (download === undefined) {
			throw new Error('Expected download action')
		}

		// Anonymous downloads resolve the same numeric storage prefix as
		// credentialed GitHub access
		expect(new URL(download.href).pathname).toBe(`/github.com/111/${oidA}`)
	})

	it('caches the public visibility lookup', async () => {
		// A single GitHub response is mocked for two batches: a second API call
		// would throw on the unmatched fetch
		mockPublicRepository('anon-cached', 222)
		mockObjectHead(oidA, 200, 8, 'github.com/222')
		mockObjectHead(oidA, 200, 8, 'github.com/222')

		const first = await postAnonymous('anon-cached', 'download')
		expect(first.status).toBe(200)

		const second = await postAnonymous('anon-cached', 'download')
		expect(second.status).toBe(200)
	})

	it('prompts for credentials when the repo is private or missing', async () => {
		mockPublicRepositoryError('anon-private', 404)
		const response = await postAnonymous('anon-private', 'download')
		expect(response.status).toBe(401)
		expect(response.headers.get('LFS-Authenticate')).toBe('Basic realm="Git LFS"')
	})

	it('prompts for credentials when the GitHub API rate limit is hit', async () => {
		mockPublicRepositoryError('anon-limited', 403)
		const response = await postAnonymous('anon-limited', 'download')
		expect(response.status).toBe(401)
		expect(response.headers.get('LFS-Authenticate')).toBe('Basic realm="Git LFS"')
	})

	it('returns 502 instead of prompting for credentials when GitHub fails', async () => {
		vi.spyOn(console, 'error').mockReturnValue()
		mockPublicRepositoryError('anon-unavailable', 503)
		const response = await postAnonymous('anon-unavailable', 'download')
		expect(response.status).toBe(502)
		expect(response.headers.has('LFS-Authenticate')).toBe(false)
	})

	it('rejects anonymous downloads from a repo transferred out of the allowlist', async () => {
		mockPublicRepository('anon-transferred', 333, 'new-owner')
		const response = await postAnonymous('anon-transferred', 'download')
		expect(response.status).toBe(403)
	})

	it('rejects anonymous uploads', async () => {
		// No GitHub mock: anonymous authorization never runs for uploads
		const response = await postAnonymous('anon-upload', 'upload')
		expect(response.status).toBe(401)
	})

	it('rejects anonymous requests on single-segment paths', async () => {
		const response = await post(
			`/${selfIssuedRepositoryName}/objects/batch`,
			{ objects: [{ oid: oidA, size: 8 }], operation: 'download' },
			{},
		)
		expect(response.status).toBe(401)
	})
})

describe('request body limit', () => {
	it('rejects oversized request bodies with 413 before parsing or auth', async () => {
		// No GitHub or R2 mocks: the body is refused before any outbound call
		const response = await post('/kitschpatrol/repo/objects/batch', {
			objects: [{ oid: oidA, size: 8 }],
			operation: 'download',
			padding: 'x'.repeat(300_000),
		})
		expect(response.status).toBe(413)
	})
})

describe('path parsing', () => {
	it('rejects malformed percent-encoding with 422 instead of crashing', async () => {
		const response = await post('/kitschpatrol/repo%zz/objects/batch', {
			objects: [{ oid: oidA, size: 8 }],
			operation: 'download',
		})
		expect(response.status).toBe(422)
	})
})

describe('explicit provider host paths', () => {
	it('treats /github.com/<owner>/<repo> the same as the two-segment default', async () => {
		mockGitHubRepository({ pull: true, push: true })
		mockObjectHead(oidA, 404)
		const response = await post('/github.com/kitschpatrol/repo/objects/batch', {
			objects: [{ oid: oidA, size: 8 }],
			operation: 'upload',
		})
		expect(response.status).toBe(200)

		const body = await parseBatchResponse(response)
		const object = getSuccessObject(body)
		const upload = object.actions?.upload
		if (upload === undefined) {
			throw new Error('Expected upload action')
		}

		// Storage resolves to the same provider-namespaced prefix as the
		// two-segment form
		expect(new URL(upload.href).pathname).toBe(`/github.com/${repositoryId}/${oidA}`)
	})

	it('matches the host case-insensitively', async () => {
		mockGitHubRepository({ pull: true, push: false })
		mockObjectHead(oidA, 200, 8)
		const response = await post('/GitHub.com/kitschpatrol/repo/objects/batch', {
			objects: [{ oid: oidA, size: 8 }],
			operation: 'download',
		})
		expect(response.status).toBe(200)
	})

	it('rejects unsupported provider hosts', async () => {
		const response = await post('/bitbucket.org/kitschpatrol/repo/objects/batch', {
			objects: [{ oid: oidA, size: 8 }],
			operation: 'download',
		})
		expect(response.status).toBe(404)
	})

	it('still enforces the owner allowlist on explicit host paths', async () => {
		const response = await post('/github.com/attacker/repo/objects/batch', {
			objects: [{ oid: oidA, size: 8 }],
			operation: 'download',
		})
		expect(response.status).toBe(403)
	})
})
