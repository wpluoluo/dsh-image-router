/**
 * 选路策略 —— 和实现分离。
 *
 * 通道实现（providers/）只关心「怎么做出产物」；
 * 这里只关心「什么情况下优先用谁」，改策略不用碰任何 provider。
 */

/** 默认优先级：云端质量优先，客户端/local 兜底。 */
export const ORDERS = {
  image: ['openai-images', 'gemini', 'qianwen', 'doubao', 'workbuddy', 'comfyui'],
  video: ['gemini', 'volcengine', 'dashscope', 'kling', 'qianwen', 'doubao'],
  audio: ['gemini', 'qianwen', 'doubao'],
}

/**
 * 按场景调整顺序。
 * @param {object} opts
 *   kind          产物类型
 *   costFirst     true=省钱优先（本地/客户端前置）
 *   qualityFirst  true=质量优先（云端前置）
 *   skip          需要跳过的通道（例如当前宿主自己那条）
 */
export function orderFor({ kind, costFirst = false, qualityFirst = false, skip = [] } = {}) {
  let list = [...(ORDERS[kind] || [])]
  const free = ['comfyui', 'qianwen', 'doubao']
  if (costFirst) list.sort((a, b) => (free.includes(b) ? 1 : 0) - (free.includes(a) ? 1 : 0))
  if (qualityFirst) list.sort((a, b) => (free.includes(a) ? 1 : 0) - (free.includes(b) ? 1 : 0))
  if (skip.length) list = list.filter((id) => !skip.includes(id))
  return list
}

/** 从用户那句话推断偏好。 */
export function preferenceFromText(text) {
  const t = String(text || '')
  if (/省钱|免费|不花钱|本地|便宜|批量|草稿|要求不高/.test(t)) return 'cost'
  if (/质量|最好|商用|精细|高清|精品|主视觉/.test(t)) return 'quality'
  return null
}
