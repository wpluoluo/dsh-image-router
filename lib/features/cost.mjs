/**
 * 成本预估与预算控制。
 *
 * 付费通道会烧钱：一张 4K 图、一段 8 秒 1080p 视频，几十张跑下来就是真金白银。
 * 所以出图前必须先算账，跑的时候要能刹车。
 *
 * 价格是**参考价**（按各家公开定价折算成人民币），实际以服务商账单为准。
 */

/** 每单位参考价（元）。计量单位：image=张，video/audio=秒。 */
export const PRICE = {
  // relay 是通道名，具体花多少取决于它背后的 provider；这里给保守默认价
  relay: { image: 0.3, video: 3.0, audio: 0.05, currency: 'CNY' },
  openai: { image: 0.3, currency: 'CNY' },
  gemini: { image: 0.3, video: 3.0, audio: 0.05, currency: 'CNY' },
  volcengine: { image: 0.2, video: 0.5, currency: 'CNY' },
  dashscope: { image: 0.15, video: 1.0, currency: 'CNY' },
  kling: { video: 0.35, currency: 'CNY' },
  workbuddy: { image: 0.5, currency: 'CNY', note: '按积分折算，约 5 积分/张' },
  comfyui: { image: 0, video: 0, currency: 'CNY', note: '本地，只费电' },
  qianwen: { image: 0, video: 0, audio: 0, currency: 'CNY', note: '客户端额度，不额外计费' },
  doubao: { image: 0, video: 0, audio: 0, currency: 'CNY', note: '客户端额度' },
}

/** 免费通道（本地或客户端额度）。 */
export const FREE_CHANNELS = ['comfyui', 'qianwen', 'doubao']

export function estimateCost({ channel, kind = 'image', count = 1, duration, secondsPerClip }) {
  const table = PRICE[channel] || {}
  const unitPrice = Number(table[kind] || 0)
  if (!unitPrice) return { cost: 0, currency: table.currency || 'CNY', free: true, detail: channel + ' 不计费' }
  if (kind === 'image') {
    const n = Math.max(1, Number(count) || 1)
    return { cost: +(unitPrice * n).toFixed(4), currency: table.currency || 'CNY', free: false, detail: n + ' 张 × ' + unitPrice + ' 元' }
  }
  const secs = Number(duration || secondsPerClip || 5)
  return { cost: +(unitPrice * secs).toFixed(4), currency: table.currency || 'CNY', free: false, detail: secs + ' 秒 × ' + unitPrice + ' 元/秒' }
}

export function estimatePlan(items) {
  let total = 0
  const lines = items.map((it) => {
    const est = estimateCost(it)
    total += est.cost
    return { ...it, ...est }
  })
  return { total: +total.toFixed(4), currency: 'CNY', lines, allFree: lines.every((l) => l.free) }
}

/** 预算闸门：每花一笔走 spend()，超预算立刻抛错让上层停手。 */
export class Budget {
  constructor(limit) {
    this.limit = typeof limit === 'number' && limit >= 0 ? limit : null
    this.spent = 0
    this.entries = []
  }

  canAfford(cost) {
    if (this.limit === null) return true
    return this.spent + cost <= this.limit + 1e-9
  }

  spend(cost, label = '') {
    if (!this.canAfford(cost)) {
      const remain = (this.limit - this.spent).toFixed(2)
      throw new Error('预算不足：已花 ' + this.spent.toFixed(2) + ' 元，剩余 ' + remain + ' 元，本笔需 ' + cost.toFixed(2) + ' 元'
        + (label ? '（' + label + '）' : '') + '。调高 --budget 或改走免费通道。')
    }
    this.spent += cost
    this.entries.push({ cost, label, at: Date.now() })
    return this.remaining()
  }

  remaining() {
    return this.limit === null ? Infinity : +(this.limit - this.spent).toFixed(4)
  }

  summary() {
    return {
      limit: this.limit,
      spent: +this.spent.toFixed(4),
      remaining: this.limit === null ? null : this.remaining(),
      entries: this.entries.length,
    }
  }
}
