/* eslint-disable ts/naming-convention -- HTTP header names are not camelCase */

/**
 * End-to-end transfer tests: a real Git LFS client and plain HTTP requests
 * against the worker under `wrangler dev`, with URLs the worker issued being
 * sent to actual storage. See harness.ts for the two storage modes.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Action, GitLfsBatchResponseObject } from '../../src/schemas.ts'
import type { Server } from './harness.ts'
import { gitLfsBatchResponseSchema } from '../../src/schemas.ts'
import { createGitSandbox, getStorageMode, startServer } from './harness.ts'

const mime = 'application/vnd.git-lfs+json'
const mode = getStorageMode()

// Copied out of Node's Buffer pool so the same bytes can be a fetch body
type Bytes = Uint8Array<ArrayBuffer>

type TestObject = { content: Bytes; oid: string; size: number }

function createBytes(size: number): Bytes {
	return new Uint8Array(randomBytes(size))
}

function createObject(size = 4096): TestObject {
	const content = createBytes(size)
	return { content, oid: createHash('sha256').update(content).digest('hex'), size }
}

// Each test gets its own repository, and so its own storage prefix
function createRepositoryName(): string {
	return `e2e-${randomUUID()}`
}

/**
 * Sends a body to an upload action's URL and returns storage's HTTP status. The
 * action's own headers are sent unless others are given.
 */
async function put(
	action: Action,
	body: Bytes,
	headers: Record<string, string> = action.header ?? {},
): Promise<number> {
	const response = await fetch(action.href, { body, headers, method: 'PUT' })
	await response.body?.cancel()
	return response.status
}

describe(`transfers through ${mode} storage`, () => {
	let server: Server
	let isServerStarted = false
	const storedObjects: Array<{ oid: string; repositoryName: string }> = []

	async function requestBatch(
		repositoryName: string,
		operation: 'download' | 'upload',
		object: TestObject,
	): Promise<GitLfsBatchResponseObject> {
		const token = await server.mintToken(repositoryName)
		const response = await fetch(`${server.origin}/${repositoryName}/objects/batch`, {
			body: JSON.stringify({ objects: [{ oid: object.oid, size: object.size }], operation }),
			headers: {
				Accept: mime,
				Authorization: `Basic ${Buffer.from(`token:${token}`).toString('base64')}`,
				'Content-Type': mime,
			},
			method: 'POST',
		})
		expect(response.status).toBe(200)

		const [batchObject] = gitLfsBatchResponseSchema.parse(await response.json()).objects
		if (batchObject === undefined || 'error' in batchObject) {
			throw new Error(`Expected a successful batch object, received ${JSON.stringify(batchObject)}`)
		}

		return batchObject
	}

	async function requestUploadAction(repositoryName: string, object: TestObject): Promise<Action> {
		const { actions } = await requestBatch(repositoryName, 'upload', object)
		if (actions?.upload === undefined) {
			throw new Error('Expected an upload action')
		}

		// Whatever a test goes on to send, anything that lands is cleaned up
		storedObjects.push({ oid: object.oid, repositoryName })
		return actions.upload
	}

	beforeAll(async () => {
		server = await startServer(mode)
		isServerStarted = true
	})

	afterAll(async () => {
		// A failed start has nothing to clean up, and touching the server here
		// would bury the startup error under a second one
		if (!isServerStarted) {
			return
		}

		// The local emulator's state is discarded with the server. A real bucket
		// keeps whatever the tests stored unless it is deleted here
		if (mode === 'live') {
			await Promise.all(
				storedObjects.map(async ({ oid, repositoryName }) =>
					server.deleteObject(repositoryName, oid),
				),
			)
		}

		await server.stop()
	})

	it('pushes new objects with git-lfs and returns identical bytes to a fresh clone', async () => {
		const repositoryName = createRepositoryName()
		const objects = [createObject(), createObject(64 * 1024)]
		storedObjects.push(...objects.map(({ oid }) => ({ oid, repositoryName })))

		const sandbox = await createGitSandbox(server.origin, await server.mintToken(repositoryName))
		try {
			const remote = path.join(sandbox.directory, 'remote.git')
			const work = path.join(sandbox.directory, 'work')
			const clone = path.join(sandbox.directory, 'clone')

			await sandbox.git(['init', '--bare', remote])
			await sandbox.git(['init', work])
			await writeFile(
				path.join(work, '.lfsconfig'),
				`[lfs]\n\turl = ${server.origin}/${repositoryName}\n`,
			)
			await writeFile(
				path.join(work, '.gitattributes'),
				'*.bin filter=lfs diff=lfs merge=lfs -text\n',
			)
			for (const [index, { content }] of objects.entries()) {
				await writeFile(path.join(work, `payload-${index}.bin`), content)
			}

			await sandbox.git(['add', '.'], work)
			await sandbox.git(['commit', '--message', 'Add payloads.'], work)

			// Both files must have gone through the LFS clean filter, or the push
			// below would succeed without transferring anything
			const tracked = await sandbox.git(['lfs', 'ls-files', '--long'], work)
			for (const { oid } of objects) {
				expect(tracked).toContain(oid)
			}

			await sandbox.git(['remote', 'add', 'origin', remote], work)
			await sandbox.git(['push', 'origin', 'main'], work)

			await sandbox.git(['clone', remote, clone])
			for (const [index, { content }] of objects.entries()) {
				const cloned = await readFile(path.join(clone, `payload-${index}.bin`))
				expect(cloned.equals(content)).toBe(true)
			}
		} finally {
			await sandbox.remove()
		}
	})

	it('stores an upload sent to the issued URL and then reports it as already uploaded', async () => {
		const repositoryName = createRepositoryName()
		const object = createObject()

		const upload = await requestUploadAction(repositoryName, object)
		expect(await put(upload, object.content)).toBe(200)

		const secondUpload = await requestBatch(repositoryName, 'upload', object)
		expect(secondUpload.actions).toBeUndefined()

		const download = await requestBatch(repositoryName, 'download', object)
		const response = await fetch(download.actions?.download?.href ?? '')
		expect(response.status).toBe(200)
		expect(Buffer.from(await response.arrayBuffer()).equals(object.content)).toBe(true)
	})

	it('rejects an upload whose size differs from the signed size', async () => {
		const repositoryName = createRepositoryName()
		const object = createObject()

		const upload = await requestUploadAction(repositoryName, object)
		expect(await put(upload, object.content.subarray(1))).toBe(403)
		expect(await put(upload, new Uint8Array([...object.content, 0]))).toBe(403)

		// Nothing was stored, so the object is still offered for upload
		const retry = await requestBatch(repositoryName, 'upload', object)
		expect(retry.actions?.upload).toBeDefined()
	})

	it('rejects an upload sent without the signed checksum header', async () => {
		const repositoryName = createRepositoryName()
		const object = createObject()

		const upload = await requestUploadAction(repositoryName, object)
		expect(await put(upload, object.content, {})).toBe(403)
	})

	// Wrangler's local R2 emulator does not check the checksum against the
	// body, so only real storage can show that uploads are pinned to their hash
	it.runIf(mode === 'live')(
		'rejects an upload with the wrong bytes of the signed size',
		async () => {
			const repositoryName = createRepositoryName()
			const object = createObject()

			const upload = await requestUploadAction(repositoryName, object)
			expect(await put(upload, createBytes(object.size))).toBe(400)

			// Nothing was stored, so the object is still offered for upload
			const retry = await requestBatch(repositoryName, 'upload', object)
			expect(retry.actions?.upload).toBeDefined()
		},
	)
})
