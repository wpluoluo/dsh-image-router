/**
 * Provider：WorkBuddy 桌面端（CDP 驱动，按积分计费）
 * 客户端/本地通道，不计费；找不到客户端会抛出可读的错误（由 router 归类）。
 */
import * as mod from '../workbuddy-cdp.mjs'

export default {
  id: 'workbuddy',
  label: 'WorkBuddy（CDP）',
  kinds: ["image"],
  authFields: [],
  remote: false,
  match() {
    // 客户端通道是兜底，给固定分，让云协议优先；显式 --channel 时直接选中
    return 40
  },
  estimate() {
    return { cost: 0, free: true, detail: '本地或客户端额度，不额外计费' }
  },
  async run(ctx) {
    return mod.generate({ ...ctx })
  },
}
