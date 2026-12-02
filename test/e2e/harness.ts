/* eslint-disable ts/naming-convention -- Worker binding and Git environment names are UPPER_CASE by convention */

/**
 * Harness for the end-to-end tests: runs the worker under `wrangler dev`, mints
 * throwaway self-issued tokens, and drives a real Git LFS client in a sandbox
 * isolated from the developer's Git configuration.
 *
 * Storage is either Wrangler's local R2 emulator ("local", the default) or a
 * real bucket ("live"), selected by the `E2E_STORAGE` environment variable.
 */

import { AwsClient } from 'aws4fetch'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { selfIssuedTokenIssuer } from '../../src/self-issued.ts'

const projectRoot = path.resolve(import.meta.dirname, '../..')
const wranglerBin = path.join(projectRoot, 'node_modules/wrangler/bin/wrangler.js')
const wranglerConfig = path.join(import.meta.dirname, 'wrangler.jsonc')

// Must match the bucket and credentials in wrangler.jsonc
const localStorage = {
	accessKeyId: 'e2e-key-id',
	bucketPath: '/cdn-cgi/local/r2/s3/e2e-bucket',
	secretAccessKey: 'e2e-secret-key',
}

const serverStartTimeout = 60_000

// Presigned URLs are bearer credentials until they expire, and CI logs for
// this repository are public
const presignedQueryRegex = /\?X-Amz-[^\s"']+/gv

export type StorageMode = 'live' | 'local'

type StorageSettings = {
	S3_BUCKET_URL: string
	S3_READ_KEY_ID: string
	S3_READ_SECRET_KEY: string
	S3_READ_WRITE_KEY_ID: string
	S3_READ_WRITE_SECRET_KEY: string
}

export type Server = {
	/** Deletes an object straight from storage, bypassing the worker. */
	deleteObject: (repositoryName: string, oid: string) => Promise<void>
	/** Mints a pull and push token for a single-segment repository name. */
	mintToken: (repositoryName: string) => Promise<string>
	/** The worker's origin, e.g. `http://127.0.0.1:51234`. */
	origin: string
	stop: () => Promise<void>
}

export type GitSandbox = {
	directory: string
	/**
	 * Runs Git in `cwd` (the sandbox directory by default) and returns its
	 * stdout.
	 */
	git: (gitArguments: string[], cwd?: string) => Promise<string>
	remove: () => Promise<void>
}

/**
 * Reads the storage mode from `E2E_STORAGE`, defaulting to the local emulator.
 */
export function getStorageMode(): StorageMode {
	const mode = process.env.E2E_STORAGE ?? 'local'
	if (mode !== 'live' && mode !== 'local') {
		throw new Error(`E2E_STORAGE must be "local" or "live", received "${mode}".`)
	}

	return mode
}

function redact(text: string): string {
	return text.replaceAll(presignedQueryRegex, '?<redacted>')
}

function isSet(value: string | undefined): value is string {
	return value !== undefined && value !== ''
}

async function getFreePort(): Promise<number> {
	const server = createServer()
	await new Promise<void>((resolve) => {
		server.listen(0, '127.0.0.1', resolve)
	})
	const address = server.address()
	await new Promise((resolve) => {
		server.close(resolve)
	})
	if (address === null || typeof address === 'string') {
		throw new Error('Could not determine a free port.')
	}

	return address.port
}

/**
 * Reads real bucket settings from the environment, loading the deployment's
 * `.env` first when it exists so local runs need no extra setup. The names
 * match the worker's own bindings, including the deprecated bucket and endpoint
 * pair as a fallback for the URL.
 */
function readLiveStorageSettings(): StorageSettings {
	const dotenvPath = path.join(projectRoot, '.env')
	if (existsSync(dotenvPath)) {
		// Variables already in the environment take precedence
		process.loadEnvFile(dotenvPath)
	}

	const { S3_BUCKET, S3_BUCKET_URL, S3_ENDPOINT } = process.env
	const deprecatedBucketUrl =
		isSet(S3_BUCKET) && isSet(S3_ENDPOINT) ? `https://${S3_BUCKET}.${S3_ENDPOINT}` : undefined

	const settings = {
		S3_BUCKET_URL: isSet(S3_BUCKET_URL) ? S3_BUCKET_URL : deprecatedBucketUrl,
		S3_READ_KEY_ID: process.env.S3_READ_KEY_ID,
		S3_READ_SECRET_KEY: process.env.S3_READ_SECRET_KEY,
		S3_READ_WRITE_KEY_ID: process.env.S3_READ_WRITE_KEY_ID,
		S3_READ_WRITE_SECRET_KEY: process.env.S3_READ_WRITE_SECRET_KEY,
	}

	const missing = Object.entries(settings)
		.filter(([, value]) => !isSet(value))
		.map(([name]) => name)
	if (missing.length > 0) {
		throw new Error(
			`Live storage tests need ${missing.join(', ')}. Set them in the environment or in the project's .env file.`,
		)
	}

	return settings as StorageSettings
}

async function waitUntilReady(origin: string, hasExited: () => boolean): Promise<void> {
	const deadline = Date.now() + serverStartTimeout
	while (Date.now() < deadline) {
		if (hasExited()) {
			throw new Error('wrangler dev exited before the worker became ready.')
		}

		try {
			const response = await fetch(`${origin}/version.json`)
			if (response.ok) {
				return
			}
		} catch {
			// Not listening yet
		}

		await delay(250)
	}

	throw new Error(`The worker did not become ready within ${serverStartTimeout} ms.`)
}

/**
 * Starts the worker under `wrangler dev` on a free local port, configured for
 * the given storage and a freshly generated token signing key.
 */
export async function startServer(mode: StorageMode): Promise<Server> {
	const directory = await mkdtemp(path.join(tmpdir(), 'git-lfsaver-e2e-server-'))
	const port = await getFreePort()
	const host = `127.0.0.1:${port}`
	const origin = `http://${host}`

	const storage: StorageSettings =
		mode === 'live'
			? readLiveStorageSettings()
			: {
					S3_BUCKET_URL: `${origin}${localStorage.bucketPath}`,
					S3_READ_KEY_ID: localStorage.accessKeyId,
					S3_READ_SECRET_KEY: localStorage.secretAccessKey,
					S3_READ_WRITE_KEY_ID: localStorage.accessKeyId,
					S3_READ_WRITE_SECRET_KEY: localStorage.secretAccessKey,
				}

	const { privateKey, publicKey } = await generateKeyPair('EdDSA', {
		crv: 'Ed25519',
		extractable: true,
	})
	const { x: tokenPublicKey } = await exportJWK(publicKey)
	if (tokenPublicKey === undefined) {
		throw new Error('Could not export the token public key.')
	}

	// Passed as a file rather than --var flags so secrets stay out of the
	// process list
	const envFile = path.join(directory, 'worker.env')
	const bindings = { ...storage, SELF_ISSUED_TOKEN_PUBLIC_KEY: tokenPublicKey }
	await writeFile(
		envFile,
		Object.entries(bindings)
			.map(([name, value]) => `${name}=${value}\n`)
			.join(''),
		{ mode: 0o600 },
	)

	const wrangler = spawn(
		process.execPath,
		[
			wranglerBin,
			'dev',
			'--config',
			wranglerConfig,
			'--ip',
			'127.0.0.1',
			'--port',
			String(port),
			'--env-file',
			envFile,
			'--persist-to',
			path.join(directory, 'state'),
			'--show-interactive-dev-session=false',
		],
		{
			env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
			stdio: ['ignore', 'pipe', 'pipe'],
		},
	)

	// Wrangler prints binding names with their values hidden, so its output is
	// safe to surface when startup fails
	let output = ''
	function collectOutput(chunk: string): void {
		output += chunk
	}

	wrangler.stdout.setEncoding('utf8').on('data', collectOutput)
	wrangler.stderr.setEncoding('utf8').on('data', collectOutput)

	const hasExited = () => wrangler.exitCode !== null || wrangler.signalCode !== null

	async function stop(): Promise<void> {
		wrangler.kill()
		while (!hasExited()) {
			await delay(50)
		}

		await rm(directory, { force: true, maxRetries: 5, recursive: true })
	}

	try {
		await waitUntilReady(origin, hasExited)
	} catch (error) {
		await stop()
		throw new Error(`${String(error)}\n\nwrangler dev output:\n${redact(output)}`, { cause: error })
	}

	const storageClient = new AwsClient({
		accessKeyId: storage.S3_READ_WRITE_KEY_ID,
		retries: 0,
		secretAccessKey: storage.S3_READ_WRITE_SECRET_KEY,
		service: 's3',
	})

	return {
		async deleteObject(repositoryName, oid) {
			const response = await storageClient.fetch(
				`${storage.S3_BUCKET_URL}/self/${repositoryName}/${oid}`,
				{ method: 'DELETE' },
			)
			if (!response.ok) {
				throw new Error(`Storage returned HTTP ${response.status} deleting test object "${oid}".`)
			}
		},
		async mintToken(repositoryName) {
			return new SignJWT({ pull: true, push: true, repo: repositoryName })
				.setProtectedHeader({ alg: 'EdDSA' })
				.setIssuer(selfIssuedTokenIssuer)
				.setAudience(host)
				.setIssuedAt()
				.setExpirationTime('10m')
				.sign(privateKey)
		},
		origin,
		stop,
	}
}

/**
 * Creates a directory for Git work with its own global configuration: Git LFS
 * filters installed, a fixed identity, and a credential store holding only the
 * given token for the worker's origin. The developer's own Git configuration
 * and credential helpers are never consulted.
 */
export async function createGitSandbox(origin: string, token: string): Promise<GitSandbox> {
	const directory = await mkdtemp(path.join(tmpdir(), 'git-lfsaver-e2e-git-'))
	const home = path.join(directory, 'home')
	await mkdir(home)

	const credentialsFile = path.join(home, 'credentials')
	const { host, protocol } = new URL(origin)
	await writeFile(credentialsFile, `${protocol}//token:${token}@${host}\n`, { mode: 0o600 })

	const environment = {
		...process.env,
		GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
		GIT_CONFIG_NOSYSTEM: '1',
		GIT_TERMINAL_PROMPT: '0',
		HOME: home,
	}

	async function git(gitArguments: string[], cwd = directory): Promise<string> {
		return new Promise((resolve, reject) => {
			execFile('git', gitArguments, { cwd, env: environment }, (error, stdout, stderr) => {
				if (error === null) {
					resolve(stdout)
				} else {
					// Git's own error message repeats stderr without redaction, so
					// it is replaced rather than wrapped
					reject(new Error(`git ${gitArguments.join(' ')} failed:\n${redact(stderr)}`))
				}
			})
		})
	}

	await git(['config', '--global', 'user.name', 'End-to-end test'])
	await git(['config', '--global', 'user.email', 'e2e@example.com'])
	await git(['config', '--global', 'init.defaultBranch', 'main'])
	await git(['config', '--global', 'commit.gpgsign', 'false'])
	await git(['config', '--global', 'credential.helper', `store --file="${credentialsFile}"`])
	// Fail fast: the client would otherwise retry a rejected transfer for over a minute
	await git(['config', '--global', 'lfs.transfer.maxretries', '1'])
	await git(['lfs', 'install', '--skip-repo'])

	return {
		directory,
		git,
		async remove() {
			await rm(directory, { force: true, maxRetries: 5, recursive: true })
		},
	}
}
