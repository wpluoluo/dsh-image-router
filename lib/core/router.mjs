/**
 * 路由 —— 按顺序尝试 provider，第一个成功的算数。
 *
 * 职责边界：
 *   registry 决定「有哪些 provider」
 *   router   决定「按什么顺序试、怎么降级、怎么记账、怎么报错」
 *   具体服务只关心「怎么把这张图/这段视频做出来」
 *
 * 这样新增一家服务不需要碰这里。
 */
import { selectProviders } from './registry.mjs'
import { classifyError, explainError, ERRORS } from './contract.mjs'
import * as relay from '../relay.mjs'
import { logEvent } from '../features/logger.mjs'

/** 每次尝试的记录，最终一起返回，便于用户看清走了哪条路。 */
function note(attempts, id, status, detail) {
  attempts.push({ id, status, detail: detail ? String(detail).slice(0, 200) : '' })
}

/**
 * 解析某个 provider 需要的凭据。
 * 云协议统一走 relay 的凭据链（config → relay.config.json → 环境变量 → secrets）。
 */
export function resolveCredential(provider, config = {}) {
  const cloud = ['openai-images', 'gemini', 'volcengine', 'dashscope', 'kling']
  if (!cloud.includes(provider.id)) return {}
  const cred = relay.resolveCredentials(config.relay || config) || {}
  const out = { baseUrl: cred.baseUrl, apiKey: cred.apiKey, model: cred.model, source: cred.source }
  // 可灵的密钥对
  const relayCfg = config.relay || config
  out.accessKey = relayCfg.accessKey || process.env.KLING_ACCESS_KEY
  out.secretKey = relayCfg.secretKey || process.env.KLING_SECRET_KEY
  return out
}

/**
 * 跑一条通道链。
 * @param {object} opts { kind, order, request, budget, log }
 * @returns {Promise<{files, channel, attempts, cost}>}
 */
export async function runRoute({ kind, order, request, budget = null, log = () => {} }) {
  const attempts = []
  const config = request.config || {}

  for (const id of order) {
    const candidates = await selectProviders({ kind, id, config })
    const provider = candidates[0]
    if (!provider) { note(attempts, id, 'skipped', '没有匹配的 provider'); continue }

    // 显式点名一条通道时，要确认当前凭据确实是这家服务的：
    // 否则会拿 A 家的地址去打 B 家的端点，报出一堆看不懂的 404。
    if (typeof provider.match === 'function') {
      let score = 0
      try { score = Number(provider.match({ cred: resolveCredential(provider, config), config })) || 0 } catch { score = 0 }
      if (score <= 0 && provider.remote !== false) {
        const cred = resolveCredential(provider, config)
        const hint = cred && cred.baseUrl
          ? '当前地址 ' + String(cred.baseUrl).replace(/\/\/([^@/]+)@/, '//***@') + ' 看起来不是这家服务。'
          : '还没有配置云 API 地址和密钥。'
        // 记录后继续试后面的通道，不要中断整条链（auto 模式下其他家可能能用）
        note(attempts, id, 'failed', '[' + ERRORS.NOT_CONFIGURED + '] 通道与凭据不匹配：' + hint)
        log('跳过 ' + id + '：凭据不匹配')
        continue
      }
    }
    if (!provider.kinds.includes(kind)) { note(attempts, id, 'skipped', '不支持 ' + kind); continue }

    try {
      // 记账
      const est = provider.estimate ? provider.estimate({ kind, count: request.count, duration: request.duration }) : { cost: 0 }
      if (budget) {
        if (!budget.canAfford(est.cost)) {
          note(attempts, id, 'skipped', '预算不足')
          continue
        }
      }

      log('尝试通道 ' + id)
      const cred = resolveCredential(provider, config)
      // 显式点名 = 用户/上层明确要用这家；auto 走下来的不算显式。
      // 用于让本地服务（ComfyUI）只在被显式要时启动，auto 模式不动用户的显卡。
      const explicit = Boolean(arguments[0] && arguments[0].explicit) || order.length === 1
      const result = await provider.run({
        ...request,
        cred,
        config: { ...(config[id] || {}), explicit },
        log,
        writeFile: request.writeFile,
        join: request.join,
      })
      if (!result || !Array.isArray(result.files) || result.files.length === 0) {
        throw new Error('provider 没有返回任何产物')
      }
      if (budget && est.cost) budget.spend(est.cost, id)
      note(attempts, id, 'ok')
      logEvent({ event: 'ok', kind, channel: id, prompt: request.prompt, files: result.files.length, cost: est.cost || 0 })
      return { ...result, channel: id, attempts, cost: est.cost || 0 }
    } catch (error) {
      const type = classifyError(error)
      const msg = String((error && error.message) || error)
      note(attempts, id, 'failed', '[' + type + '] ' + msg)
      logEvent({ event: 'fail', kind, channel: id, prompt: request.prompt, errorType: type, error: msg.slice(0, 200) })
      log('通道 ' + id + ' 失败：' + msg.slice(0, 160))
      // 预算类错误直接终止，不再试后面的
      if (type === ERRORS.BUDGET) {
        const err = new Error(explainError(type, msg))
        err.attempts = attempts
        err.type = type
        throw err
      }
    }
  }

  // 把最有信息量的失败类型带上去，避免上层只能显示「未知问题」
  const failedTypes = attempts
    .filter((a) => a.status === 'failed' && a.detail)
    .map((a) => (String(a.detail).match(/\[([a-z-]+)\]/) || [])[1])
    .filter(Boolean)
  const dominant = failedTypes.find((t) => t !== 'unknown') || ERRORS.UNKNOWN
  const detail = attempts.filter((a) => a.status === 'failed').map((a) => String(a.detail).slice(0, 160)).join('；')
  const err = new Error(detail || ('所有通道都失败了 —— ' + attempts.map((a) => a.id + '(' + a.status + ')').join(' | ')))
  err.attempts = attempts
  err.type = dominant
  err.dominantType = dominant
  throw err
}
