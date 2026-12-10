/**
 * Provider：可灵 Kling。
 * 鉴权和别家不同：用 accessKey + secretKey 签 JWT（HS256），不是普通 API key。
 */
import { detectProvider } from '../relay-providers.mjs'
import { generateKlingVideo } from '../relay-providers.mjs'

export default {
  id: 'kling',
  label: '可灵 Kling（文生/图生视频）',
  kinds: ['video'],
  authFields: ['accessKey', 'secretKey'],
  remote: true,
  match({ cred, config }) {
    return detectProvider(cred, config) === 'kling' ? 90 : 0
  },
  estimate({ duration = 5 }) {
    return { cost: +(0.35 * Math.max(1, duration)).toFixed(4), detail: duration + ' 秒 × 0.35 元/秒' }
  },
  async run(ctx) {
    const images = ctx.firstFrame ? [{ mimeType: ctx.firstFrame.mimeType, data: ctx.firstFrame.data }] : ctx.images
    return generateKlingVideo({ ...ctx, images, cred: ctx.cred })
  },
}
