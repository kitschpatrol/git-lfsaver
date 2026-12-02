/* eslint-disable ts/naming-convention -- HTTP header and GitHub API field names are not camelCase */

/**
 * Storage audit for the LFS bucket: lists every top-level prefix with its
 * object count, total size, and the repository it belongs to, flagging orphaned
 * prefixes whose GitHub repository can no longer be found.
 *
 * Usage:
 *
 * ```sh
 * pnpm run audit [--json]
 * ```
 *
 * Reads bucket credentials from `.env` (the read-only key suffices) and
 * resolves numeric prefixes via the GitHub API, authenticated with
 * `GITHUB_TOKEN` or the `gh` CLI login when available — without a credential,
 * private repositories are indistinguishable from deleted ones.
 */

import { AwsClient } from 'aws4fetch'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import process from 'node:process'
import { parseArgs } from 'node:util'
import { z } from 'zod'

const environmentKeyRegex = /^[A-Z0-9_]+$/v
const contentsBlockRegex = /<Contents>(?<block>[\s\S]*?)<\/Contents>/gv
const objectKeyRegex = /<Key>(?<key>[^<]+)<\/Key>/v
const objectSizeRegex = /<Size>(?<size>\d+)<\/Size>/v
const continuationTokenRegex = /<NextContinuationToken>(?<token>[^<]+)<\/NextContinuationToken>/v
const numericPrefixRegex = /^\d+$/v

const gitHubRepositorySchema = z.object({ full_name: z.string().optional() })

type BucketConfig = {
	bucketUrl: string
	keyId: string
	secretKey: string
}

type PrefixReport = {
	bytes: number
	objects: number
	prefix: string
	repo: string
	status: 'error' | 'ok' | 'orphaned' | 'self-issued' | 'unverified'
}

function fail(message: string): never {
	console.error(`Error: ${message}`)
	// eslint-disable-next-line unicorn/no-process-exit -- This is a CLI script
	process.exit(1)
}

async function loadBucketConfig(): Promise<BucketConfig> {
	let content: string
	try {
		content = await readFile('.env', 'utf8')
	} catch {
		fail('Could not read ".env". Run `pnpm run init` or create it as described in the readme.')
	}

	const variables: Record<string, string> = {}
	for (const line of content.split('\n')) {
		const separatorIndex = line.indexOf('=')
		if (separatorIndex === -1) {
			continue
		}

		const key = line.slice(0, separatorIndex).trim()
		if (!environmentKeyRegex.test(key)) {
			continue
		}

		let value = line.slice(separatorIndex + 1).trim()

		if (
			(value.startsWith("'") && value.endsWith("'")) ||
			(value.startsWith('"') && value.endsWith('"'))
		) {
			value = value.slice(1, -1)
		}

		// Empty values count as unset, as they do in the worker
		if (value !== '') {
			variables[key] = value
		}
	}

	const {
		S3_BUCKET: bucket,
		S3_BUCKET_URL: configuredUrl,
		S3_ENDPOINT: endpoint,
		S3_READ_KEY_ID: keyId,
		S3_READ_SECRET_KEY: secretKey,
	} = variables

	// The worker's own rule: S3_BUCKET_URL takes precedence, and the deprecated
	// S3_BUCKET and S3_ENDPOINT pair is a fallback until the next major version
	const bucketUrl =
		configuredUrl ??
		(bucket === undefined || endpoint === undefined ? undefined : `https://${bucket}.${endpoint}`)

	if (bucketUrl === undefined || keyId === undefined || secretKey === undefined) {
		fail('.env is missing one of S3_BUCKET_URL, S3_READ_KEY_ID, or S3_READ_SECRET_KEY.')
	}

	if (!URL.canParse(bucketUrl)) {
		fail(`The bucket URL in .env is not a valid URL: "${bucketUrl}".`)
	}

	return { bucketUrl, keyId, secretKey }
}

function getGitHubToken(): string | undefined {
	const environmentToken = process.env.GITHUB_TOKEN
	if (environmentToken !== undefined && environmentToken.length > 0) {
		return environmentToken
	}

	try {
		const token = execFileSync('gh', ['auth', 'token'], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim()
		return token.length > 0 ? token : undefined
	} catch {
		return undefined
	}
}

async function listObjects(config_: BucketConfig): Promise<Array<{ key: string; size: number }>> {
	// The service is stated because aws4fetch can only infer it from hostnames
	// it recognizes, which leaves out custom domains and local endpoints
	const client = new AwsClient({
		accessKeyId: config_.keyId,
		secretAccessKey: config_.secretKey,
		service: 's3',
	})

	const objects: Array<{ key: string; size: number }> = []
	let continuationToken: string | undefined

	do {
		const url = new URL(config_.bucketUrl)
		url.searchParams.set('list-type', '2')
		url.searchParams.set('max-keys', '1000')
		if (continuationToken !== undefined) {
			url.searchParams.set('continuation-token', continuationToken)
		}

		const response = await client.fetch(url.href)
		if (!response.ok) {
			fail(`Bucket listing failed with HTTP ${response.status}: ${await response.text()}`)
		}

		// The ListObjectsV2 response is server-generated XML with a fixed shape
		// and URL-safe keys, so light regex extraction beats an XML dependency

		const xml = await response.text()
		for (const contents of xml.matchAll(contentsBlockRegex)) {
			const block = contents.groups?.block ?? ''
			const key = objectKeyRegex.exec(block)?.groups?.key
			const size = objectSizeRegex.exec(block)?.groups?.size
			if (key !== undefined && size !== undefined) {
				objects.push({ key, size: Number(size) })
			}
		}

		continuationToken = continuationTokenRegex.exec(xml)?.groups?.token
	} while (continuationToken !== undefined)

	return objects
}

function getPrefix(key: string): string {
	// Storage is namespaced as <provider>/<stable-id>/<oid>: github.com/<id>
	// for GitHub repos, self/<name> for self-issued repos
	const segments = key.split('/')
	return (segments[0] === 'github.com' || segments[0] === 'self') && segments.length > 1
		? `${segments[0]}/${segments[1] ?? ''}`
		: (segments[0] ?? key)
}

async function resolveGitHubRepository(
	id: string,
	token: string | undefined,
): Promise<{ repo: string; status: PrefixReport['status'] }> {
	const headers: Record<string, string> = {
		Accept: 'application/vnd.github+json',
		'User-Agent': 'git-lfsaver-storage-audit',
	}
	if (token !== undefined) {
		headers.Authorization = `Bearer ${token}`
	}

	const response = await fetch(`https://api.github.com/repositories/${id}`, { headers })
	if (response.status === 404) {
		// A 404 is ambiguous: without a credential every private repo 404s, and
		// even with one, private repos the token can't see (e.g. outside a
		// fine-grained token's grant) 404 exactly like deleted repos do
		return token === undefined
			? { repo: '(unverified)', status: 'unverified' }
			: { repo: '(deleted or inaccessible)', status: 'orphaned' }
	}

	if (!response.ok) {
		return { repo: `(GitHub error ${response.status})`, status: 'error' }
	}

	const data = gitHubRepositorySchema.safeParse(await response.json())
	return { repo: (data.success ? data.data.full_name : undefined) ?? '(unnamed)', status: 'ok' }
}

function formatBytes(bytes: number): string {
	let value = bytes
	let unit = 'B'
	for (const nextUnit of ['KiB', 'MiB', 'GiB', 'TiB']) {
		if (value < 1024) {
			break
		}

		value /= 1024
		unit = nextUnit
	}

	return unit === 'B' ? `${value} B` : `${value.toFixed(value >= 100 ? 0 : 1)} ${unit}`
}

function printTable(reports: PrefixReport[], totals: { bytes: number; objects: number }): void {
	const header = ['Prefix', 'Repo', 'Objects', 'Size', 'Status']
	const rows = reports.map((report) => [
		report.prefix,
		report.repo,
		String(report.objects),
		formatBytes(report.bytes),
		report.status,
	])
	const totalsRow = ['Total', '', String(totals.objects), formatBytes(totals.bytes), '']

	const table = [header, ...rows, totalsRow]
	const widths = header.map((_, column) =>
		Math.max(...table.map((row) => (row[column] ?? '').length)),
	)

	// Right-align the numeric columns
	const rightAligned = new Set([2, 3])
	for (const row of table) {
		const line = row
			.map((cell, column) => {
				const width = widths[column] ?? 0
				return rightAligned.has(column) ? cell.padStart(width) : cell.padEnd(width)
			})
			.join('  ')
		console.log(line.trimEnd())
	}
}

const { values } = parseArgs({
	args: process.argv.slice(2),
	options: {
		json: { default: false, type: 'boolean' },
	},
})

const config = await loadBucketConfig()
const token = getGitHubToken()
if (token === undefined && !values.json) {
	console.error(
		'Warning: no GitHub credential found (GITHUB_TOKEN or `gh auth login`) — private repositories will be reported as "unverified" rather than "orphaned".\n',
	)
}

const objects = await listObjects(config)
if (objects.length === 0) {
	console.log(
		values.json
			? JSON.stringify({ prefixes: [], totals: { bytes: 0, objects: 0 } }, undefined, 2)
			: `Bucket "${config.bucketUrl}" is empty.`,
	)
} else {
	const groups = new Map<string, { bytes: number; objects: number }>()
	for (const object of objects) {
		const prefix = getPrefix(object.key)
		const group = groups.get(prefix) ?? { bytes: 0, objects: 0 }
		group.bytes += object.size
		group.objects += 1
		groups.set(prefix, group)
	}

	const reports: PrefixReport[] = await Promise.all(
		Array.from(groups, async ([prefix, stats]) => {
			if (prefix.startsWith('self/')) {
				return {
					...stats,
					prefix,
					repo: prefix.slice('self/'.length),
					status: 'self-issued' as const,
				}
			}

			const githubId = prefix.startsWith('github.com/')
				? prefix.slice('github.com/'.length)
				: undefined
			if (githubId === undefined || !numericPrefixRegex.test(githubId)) {
				return { ...stats, prefix, repo: '(unrecognized prefix)', status: 'error' as const }
			}

			const resolved = await resolveGitHubRepository(githubId, token)
			return { ...stats, prefix, ...resolved }
		}),
	)

	reports.sort((a, b) => b.bytes - a.bytes)
	const totals = {
		bytes: reports.reduce((sum, report) => sum + report.bytes, 0),
		objects: reports.reduce((sum, report) => sum + report.objects, 0),
	}

	if (values.json) {
		console.log(JSON.stringify({ prefixes: reports, totals }, undefined, 2))
	} else {
		printTable(reports, totals)

		if (reports.some((report) => report.status === 'orphaned')) {
			console.error(
				'\nNote: "orphaned" means this credential cannot see the repository — it may be deleted, or the token may lack access to it. Verify before deleting objects.',
			)
		}
	}
}
