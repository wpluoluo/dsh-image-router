/**
 * Provider：Google Gemini 生态。
 *   图片 Nano Banana（`generateContent` + responseModalities）
 *   视频 Veo（`predictLongRunning` + 轮询）
 *   音频 TTS（`generateContent` + responseModalities: AUDIO）
 */
import { detectProvider } from '../relay-providers.mjs'
import { generateGemini, generateVeo, generateTts } from '../relay.mjs'

const PRICE = { image: 0.3, video: 3.0, audio: 0.05 }

export default {
  id: 'gemini',
  label: 'Google Gemini（Nano Banana / Veo / TTS）',
  kinds: ['image', 'video', 'audio'],
  authFields: ['apiKey', 'baseUrl'],
  remote: true,
  match({ cred, config }) {
    return detectProvider(cred, config) === 'gemini' ? 100 : 0
  },
  estimate({ kind = 'image', count = 1, duration }) {
    const unit = PRICE[kind] || 0
    const n = kind === 'image' ? Math.max(1, count) : Math.max(1, duration || 5)
    return { cost: +(unit * n).toFixed(4), detail: kind === 'image' ? n + ' 张 × ' + unit + ' 元' : n + ' 秒 × ' + unit + ' 元/秒' }
  },
  async run(ctx) {
    if (ctx.kind === 'video') {
      // 图生视频：Veo 的首帧走 instance.image
      const images = ctx.firstFrame ? [{ mimeType: ctx.firstFrame.mimeType, data: ctx.firstFrame.data }] : ctx.images
      return generateVeo({ ...ctx, images, cred: ctx.cred })
    }
    if (ctx.kind === 'audio') return generateTts({ ...ctx, cred: ctx.cred })

    // 局部重绘：Gemini 不吃 mask 文件，但能把「遮罩图」当参考图看，
    // 配合提示词说清「只改白色区域」，实测比纯坐标描述更准。
    let images = ctx.images || []
    let prompt = ctx.prompt
    if (ctx.mask) {
      images = [...images, { mimeType: ctx.mask.mimeType || 'image/png', data: ctx.mask.data }]
      prompt = prompt + '\n\n第二张是遮罩图：白色区域是允许修改的部分，黑色区域必须原样保留。'
    }
    return generateGemini({ ...ctx, images, prompt, cred: ctx.cred })
  },
}
