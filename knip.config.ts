import { knipConfig } from '@kitschpatrol/knip-config'

export default knipConfig({
	entry: ['wrangler.config.ts'],
	ignore: ['src/schemas.ts'],
})
