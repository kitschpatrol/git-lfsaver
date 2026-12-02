/* eslint-disable ts/naming-convention -- Environment variable names are UPPER_CASE by convention */

import { defineConfig } from 'vitest/config'

/**
 * End-to-end tests run in Node, outside the Workers pool the unit tests use:
 * they start `wrangler dev` and drive a real Git LFS client against it. `--mode
 * live` runs them against a real bucket instead of the local emulator.
 */
export default defineConfig(({ mode }) => ({
	test: {
		env: { E2E_STORAGE: mode === 'live' ? 'live' : 'local' },
		fileParallelism: false,
		hookTimeout: 120_000,
		include: ['test/e2e/**/*.e2e.ts'],
		testTimeout: 120_000,
	},
}))
