/**
 * Provider：火山方舟。
 *   视频 Seedance（`/contents/generations/tasks` + 轮询）
 *   图片 Seedream 走 OpenAI 兼容协议，由 openai-images 承接
 */
import { detectProvider } from '../relay-providers.mjs'
import { generateVolcengineVideo } from '../relay-providers.mjs'

export default {
  id: 'volcengine',
  label: '火山方舟（Seedance 视频）',
  kinds: ['video'],
  authFields: ['baseUrl', 'apiKey'],
  remote: true,
  match({ cred, config }) {
    return detectProvider(cred, config) === 'volcengine' ? 90 : 0
  },
  estimate({ duration = 5 }) {
    return { cost: +(0.5 * Math.max(1, duration)).toFixed(4), detail: duration + ' 秒 × 0.5 元/秒' }
  },
  async run(ctx) {
    // 图生视频：首帧优先，其次参考图
    const images = ctx.firstFrame ? [{ mimeType: ctx.firstFrame.mimeType, data: ctx.firstFrame.data }] : ctx.images
    return generateVolcengineVideo({ ...ctx, images, cred: ctx.cred })
  },
}
