/**
 * Provider：阿里百炼 万相视频。
 * 创建任务必须带 `X-DashScope-Async: enable`，再轮询 `/tasks/{id}`。
 * 图片同样走 OpenAI 兼容模式，由 openai-images 承接。
 */
import { detectProvider } from '../relay-providers.mjs'
import { generateDashscopeVideo } from '../relay-providers.mjs'

export default {
  id: 'dashscope',
  label: '阿里百炼（万相视频）',
  kinds: ['video'],
  authFields: ['baseUrl', 'apiKey'],
  remote: true,
  match({ cred, config }) {
    return detectProvider(cred, config) === 'dashscope' ? 90 : 0
  },
  estimate({ duration = 5 }) {
    return { cost: +(1.0 * Math.max(1, duration)).toFixed(4), detail: duration + ' 秒 × 1 元/秒' }
  },
  async run(ctx) {
    const images = ctx.firstFrame ? [{ mimeType: ctx.firstFrame.mimeType, data: ctx.firstFrame.data }] : ctx.images
    return generateDashscopeVideo({ ...ctx, images, cred: ctx.cred })
  },
}
