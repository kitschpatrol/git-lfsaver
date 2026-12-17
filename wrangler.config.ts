import { defineWranglerConfig } from 'wrangler/experimental-config'

export default defineWranglerConfig({
	dev: {
		localProtocol: 'https',
	},
	tsconfig: 'tsconfig.build.json',
	types: {
		generate: true,
	},
})
