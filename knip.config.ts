import { knipConfig } from '@kitschpatrol/knip-config'

export default knipConfig({
	ignore: ['src/schemas.ts'],
	// The end-to-end test harness runs its binary by path, which Knip can't trace
	ignoreDependencies: ['wrangler'],
})
