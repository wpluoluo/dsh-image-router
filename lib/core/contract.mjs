/**
 * 通道契约 —— 这是整个项目的「插座标准」。
 *
 * 任何人新增一家服务，只要写一个符合本契约的文件放进 providers/，
 * 不用改路由、不用改 CLI、不用改插件注册 —— registry 自动发现。
 *
 * @typedef {object} Provider
 * @property {string}   id            唯一标识，如 'gemini' / 'volcengine'
 * @property {string}   label         人话名称，给日志和 --doctor 用
 * @property {string[]} kinds         支持 ['image','video','audio'] 的子集
 * @property {string[]} [authFields]  需要哪些凭据字段：apiKey / baseUrl / accessKey / secretKey
 * @property {boolean}  [remote]      true=走网络（计费），false=本地或客户端额度
 * @property {(ctx:MatchContext)=>number} [match]  返回 0~100 的匹配分；不写则按显式配置匹配
 * @property {(req:CostRequest)=>CostEstimate} [estimate] 每单位成本
 * @property {(ctx:RunContext)=>Promise<RunResult>} run 真正干活
 *
 * @typedef {object} MatchContext
 * @property {{baseUrl?:string, model?:string, apiKey?:string, accessKey?:string, secretKey?:string}} cred
 * @property {object} config
 *
 * @typedef {object} CostRequest
 * @property {'image'|'video'|'audio'} kind
 * @property {number} [count]
 * @property {number} [duration]
 *
 * @typedef {object} CostEstimate
 * @property {number} cost      人民币元
 * @property {string} [detail]  人话说明
 * @property {boolean} [free]
 *
 * @typedef {object} RunContext
 * @property {'image'|'video'|'audio'} kind
 * @property {string} prompt
 * @property {number} count
 * @property {string} [size]
 * @property {number} [duration]
 * @property {string} [resolution]
 * @property {string} [quality]
 * @property {string} [negative]
 * @property {Array<{mimeType:string,data:string}>} [images]  已解析成 base64 的参考图（通用）
 * @property {{mimeType:string,data:string}} [firstFrame]     图生视频的首帧
 * @property {{mimeType:string,data:string}} [lastFrame]      尾帧（部分模型支持）
 * @property {{mimeType:string,data:string}} [mask]           重绘遮罩：白=允许改，黑=保持
 * @property {number} [seed]                                  固定种子（通道支持时生效）
 * @property {string} dir      输出目录
 * @property {object} config   provider 专属配置
 * @property {object} cred     解析后的凭据
 * @property {AbortSignal} [signal]
 * @property {(msg:string)=>void} log
 * @property {(path:string, data:Buffer)=>void} writeFile
 * @property {Function} join   path.join
 *
 * @typedef {object} RunResult
 * @property {Array<{path:string, bytes:number, format:string}>} files
 * @property {object} [meta]
 */
export const KINDS = ['image', 'video', 'audio']

/** 校验一个 provider 是否符合契约。注册时调用，坏插件早失败。 */
export function assertProvider(p, file = '') {
  const where = file ? '（' + file + '）' : ''
  if (!p || typeof p !== 'object') throw new Error('provider 必须是对象' + where)
  for (const key of ['id', 'label', 'run']) {
    if (typeof p[key] !== 'string' && typeof p[key] !== 'function') throw new Error('provider 缺少 ' + key + where)
  }
  if (typeof p.run !== 'function') throw new Error('provider.run 必须是函数' + where)
  if (!Array.isArray(p.kinds) || p.kinds.length === 0) throw new Error('provider.kinds 必须是非空数组' + where)
  for (const k of p.kinds) if (!KINDS.includes(k)) throw new Error('未知产物类型 ' + k + where)
  if (p.match && typeof p.match !== 'function') throw new Error('provider.match 必须是函数' + where)
  if (p.estimate && typeof p.estimate !== 'function') throw new Error('provider.estimate 必须是函数' + where)
  return true
}

/** 统一错误分类，让上层能按类型给不同话术。 */
export const ERRORS = {
  NOT_CONFIGURED: 'not-configured',
  INVALID_KEY: 'invalid-key',
  UNREACHABLE: 'unreachable',
  QUOTA: 'quota',
  UNSUPPORTED: 'unsupported',
  HARDWARE: 'hardware',
  TIMEOUT: 'timeout',
  APP_MISSING: 'app-missing',
  BUDGET: 'budget',
  UNKNOWN: 'unknown',
}

/** 从任意异常推断错误分类。 */
export function classifyError(error) {
  const msg = String((error && error.message) || error)
  if (/未配置|not configured|缺少 .*地址/i.test(msg)) return ERRORS.NOT_CONFIGURED
  if (/401|403|invalid.?api.?key|密钥失效|鉴权失败/i.test(msg)) return ERRORS.INVALID_KEY
  if (/429|quota|额度|积分不足/i.test(msg)) return ERRORS.QUOTA
  if (/预算不足/i.test(msg)) return ERRORS.BUDGET
  if (/超时|timeout/i.test(msg)) return ERRORS.TIMEOUT
  // 先判 HTTP 语义，再判文案，否则 "404 page not found" 会被误判成「找不到客户端」
  if (/\b404\b|page not found/i.test(msg)) return ERRORS.UNREACHABLE
  if (/找不到.*(可执行|安装|工作流|客户端)|app.?missing/i.test(msg)) return ERRORS.APP_MISSING
  if (/不支持|unsupported/i.test(msg)) return ERRORS.UNSUPPORTED
  if (/显存|跑不动|VRAM/i.test(msg)) return ERRORS.HARDWARE
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|unreachable/i.test(msg)) return ERRORS.UNREACHABLE
  return ERRORS.UNKNOWN
}

/** 错误 → 用户能执行的一句话。 */
export function explainError(type, detail = '') {
  const map = {
    [ERRORS.NOT_CONFIGURED]: '还没配接口地址和密钥：给我一个 baseUrl + apiKey 就能用',
    [ERRORS.INVALID_KEY]: '密钥无效或已过期：换一个新的 apiKey',
    [ERRORS.UNREACHABLE]: '地址连不上：确认地址写对、网络可达',
    [ERRORS.QUOTA]: '额度不足：充值或换通道，这不是链路坏了',
    [ERRORS.UNSUPPORTED]: '当前通道不支持这个能力：换一家支持的服务',
    [ERRORS.HARDWARE]: '这台机器跑不动：换量化模型或改走云端',
    [ERRORS.TIMEOUT]: '超时了：任务可能仍在服务端跑，稍后可重试',
    [ERRORS.APP_MISSING]: '找不到客户端或安装目录：装一下，或指定路径',
    [ERRORS.BUDGET]: '超出预算上限：调高 --budget 或改走免费通道',
    [ERRORS.UNKNOWN]: '未知问题',
  }
  return (map[type] || map[ERRORS.UNKNOWN]) + (detail ? '（' + String(detail).slice(0, 160) + '）' : '')
}
