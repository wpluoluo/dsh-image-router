/**
 * Provider：OpenAI 图片协议（/images/generations）。
 * 覆盖 OpenAI 官方、Azure OpenAI、阿里百炼兼容模式、火山方舟图片、第三方中转。
 */
import { detectProvider } from '../relay-providers.mjs'
import { generateOpenAI } from '../relay.mjs'

export default {
  id: 'openai-images',
  label: 'OpenAI 图片协议（官方 / Azure / 兼容端点 / 中转）',
  kinds: ['image'],
  authFields: ['baseUrl', 'apiKey'],
  remote: true,
  match({ cred, config }) {
    return detectProvider(cred, config) === 'openai' ? 60 : 0
  },
  estimate({ count = 1 }) {
    return { cost: +(0.3 * Math.max(1, count)).toFixed(4), detail: count + ' 张 × 0.3 元' }
  },
  async run(ctx) {
    return generateOpenAI({ ...ctx, cred: ctx.cred })
  },
}
