/**
 * 通道：云 API 生图（OpenAI 图片协议 /images/generations）。
 *
 * 只认协议、不认厂商。只要满足「POST {baseUrl}/images/generations、密钥鉴权、
 * 返回 b64_json 或 url」，官方 API 和第三方服务一样都能直接填：
 *
 *   OpenAI 官方    https://api.openai.com/v1                          model: gpt-image-1
 *   Azure OpenAI   https://<资源>.openai.azure.com/openai/deployments/<部署>?api-version=…   model: 部署名
 *   Azure 鉴权用 api-key 头而不是 Bearer，本模块会自动识别，也可用 config.authStyle 指定
 *   阿里百炼       https://dashscope.aliyuncs.com/compatible-mode/v1    model: 通义图像模型名
 *   火山方舟       https://ark.cn-beijing.volces.com/api/v3            model: doubao-seedream-…
 *   智谱           https://open.bigmodel.cn/api/paas/v4                model: cogview-…
 *   自建 / 其它    服务商给的 /v1 地址                                   model: 服务商给的模型名
 *
 * 注意：不同厂商的模型名不一样，model 一定要按对方文档填；不填会用兜底默认值。
 *
 * 凭据解析顺序（第一个填了 apiKey 的生效）：
 *   1. 插件 config（cordis.patch.yml 里的 relay.baseUrl / apiKey / model）
 *   2. 插件目录下的 relay.config.json（本地私有，不随代码走）
 *   3. 环境变量 GPT_IMAGE_BASE_URL / GPT_IMAGE_API_KEY / GPT_IMAGE_MODEL
 *   4. 从 cwd 逐级向上找 secrets/.env.agent.local（项目级）
 *   5. ~/.qoder/secrets/image-gen.env（跨项目兜底）
 *
 * 密钥只在进程内存里流转，不写日志、不进返回值。
 */
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { detectProvider, generateVolcengineVideo, generateDashscopeVideo, generateKlingVideo, PROVIDER_INFO } from './relay-providers.mjs'
import { loadSecret } from './features/secret-store.mjs'

export const id = 'relay'
export const label = '云 API（OpenAI 兼容图片接口）'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const LOCAL_CONFIG = join(MODULE_DIR, '..', 'relay.config.json')

/** 未配置模型名时的兜底（各服务商命名不同，可用 model 覆盖）。 */
const DEFAULT_MODEL = 'gpt-image-1'

/** 解析 KEY=VALUE 形式的 .env 文本。 */
function parseEnvFile(text) {
  const out = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    out[key] = value
  }
  return out
}

/** 从 start 目录逐级向上找 secrets/.env.agent.local。 */
function findUpwards(start, rel) {
  let dir = start
  for (let i = 0; i < 8 && dir; i++) {
    const candidate = join(dir, rel)
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

/** 读插件目录下的 relay.config.json；只取需要的三个字段。 */
function readLocalConfig() {
  if (!existsSync(LOCAL_CONFIG)) return {}
  try {
    const data = JSON.parse(readFileSync(LOCAL_CONFIG, 'utf8'))
    return { baseUrl: data.baseUrl, apiKey: data.apiKey, model: data.model }
  } catch {
    return {}
  }
}

/** 读出 { baseUrl, apiKey, model, source }；缺 apiKey 时返回 undefined。 */
export function resolveCredentials(config = {}, cwd = process.cwd()) {
  const cfgBase = typeof config.baseUrl === 'string' && config.baseUrl.trim() ? config.baseUrl.trim() : undefined
  const cfgKey = typeof config.apiKey === 'string' && config.apiKey.trim() ? config.apiKey.trim() : undefined
  const cfgModel = typeof config.model === 'string' && config.model.trim() ? config.model.trim() : undefined

  const env = process.env
  const candidates = []
  candidates.push({ source: 'plugin-config', baseUrl: cfgBase, apiKey: cfgKey, model: cfgModel })

  // 加密密钥库（DPAPI）优先级最高 —— 至少不是明文
  try {
    const vaultKey = loadSecret('relay.apiKey')
    if (vaultKey) {
      candidates.unshift({
        source: 'secret-vault',
        baseUrl: loadSecret('relay.baseUrl') || undefined,
        apiKey: vaultKey,
        model: loadSecret('relay.model') || undefined,
      })
    }
  } catch { /* 密钥库不可用就跳过 */ }

  const local = readLocalConfig()
  candidates.push({
    source: 'relay.config.json',
    baseUrl: typeof local.baseUrl === 'string' ? local.baseUrl.trim() : undefined,
    apiKey: typeof local.apiKey === 'string' ? local.apiKey.trim() : undefined,
    model: typeof local.model === 'string' ? local.model.trim() : undefined,
  })

  candidates.push({
    source: 'environment',
    baseUrl: env.GPT_IMAGE_BASE_URL, apiKey: env.GPT_IMAGE_API_KEY, model: env.GPT_IMAGE_MODEL,
  })

  for (const [source, file] of [
    ['project-secrets', findUpwards(cwd, join('secrets', '.env.agent.local'))],
    ['qoder-secrets', join(homedir(), '.qoder', 'secrets', 'image-gen.env')],
  ]) {
    if (!file || !existsSync(file)) continue
    try {
      const parsed = parseEnvFile(readFileSync(file, 'utf8'))
      candidates.push({
        source,
        baseUrl: parsed.GPT_IMAGE_BASE_URL, apiKey: parsed.GPT_IMAGE_API_KEY, model: parsed.GPT_IMAGE_MODEL,
      })
    } catch { /* 读不到就当没有 */ }
  }

  const key = candidates.find((c) => typeof c.apiKey === 'string' && c.apiKey.length > 0)
  if (!key) return undefined
  return {
    baseUrl: (key.baseUrl || cfgBase || '').replace(/\/+$/, ''),
    apiKey: key.apiKey,
    model: key.model || cfgModel || DEFAULT_MODEL,
    source: key.source,
  }
}

/** 云 API 只认固定档位尺寸。 */
const SIZE_MAP = {
  '1:1': '1024x1024', '1024x1024': '1024x1024', square: '1024x1024',
  '2:3': '1024x1536', '3:4': '1024x1536', '1024x1536': '1024x1536', portrait: '1024x1536',
  '3:2': '1536x1024', '4:3': '1536x1024', '1536x1024': '1536x1024', landscape: '1536x1024',
  auto: 'auto',
}

/** Gemini / Nano Banana 认的是比例，不认像素；这里把我们的尺寸参数折算过去。 */
const ASPECT_RATIOS = ['1:1', '3:2', '2:3', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:4', '4:1', '1:8', '8:1']

export function toAspectRatio(size) {
  if (typeof size !== 'string') return undefined
  const s = size.trim()
  if (ASPECT_RATIOS.includes(s)) return s
  const m = s.match(/^(\d{3,4})x(\d{3,4})$/)
  if (m) {
    const w = Number(m[1]), h = Number(m[2])
    // 取最接近的标准比例
    let best = '1:1', bestDiff = Infinity
    for (const r of ASPECT_RATIOS) {
      const [rw, rh] = r.split(':').map(Number)
      const diff = Math.abs(w / h - rw / rh)
      if (diff < bestDiff) { bestDiff = diff; best = r }
    }
    return best
  }
  return undefined
}

/** 分辨率档位：Gemini 用 1K / 2K / 4K。 */
export function toImageSize(quality, size) {
  if (typeof quality === 'string' && /^(1k|2k|4k)$/i.test(quality.trim())) return quality.trim().toUpperCase()
  const m = typeof size === 'string' && size.match(/^(\d{3,4})x(\d{3,4})$/)
  if (m) {
    const max = Math.max(Number(m[1]), Number(m[2]))
    if (max >= 3000) return '4K'
    if (max >= 1600) return '2K'
  }
  return undefined
}

export function normalizeSize(size) {
  if (typeof size !== 'string' || size.trim().length === 0) return '1024x1536'
  const s = size.trim()
  return SIZE_MAP[s] || (/^\d{3,4}x\d{3,4}$/.test(s) ? s : '1024x1536')
}



/**
 * 把参考图参数统一成 [{ mimeType, data }]。
 * 支持：本地路径、http(s) URL、data: URI、{path}、{data,mimeType}。
 */
export async function resolveImages(images, signal) {
  const out = []
  for (const item of images || []) {
    if (!item) continue
    try {
      if (typeof item === 'object' && item.data) {
        out.push({ mimeType: item.mimeType || 'image/png', data: item.data })
        continue
      }
      const ref = typeof item === 'string' ? item : item.path
      if (!ref) continue
      if (/^data:/.test(ref)) {
        const m = ref.match(/^data:([^;]+);base64,(.*)$/)
        if (m) out.push({ mimeType: m[1], data: m[2] })
        continue
      }
      if (/^https?:/i.test(ref)) {
        const r = await fetch(ref, { signal })
        if (!r.ok) throw new Error('下载参考图失败 HTTP ' + r.status)
        const ct = r.headers.get('content-type') || 'image/png'
        out.push({ mimeType: ct.split(';')[0], data: Buffer.from(await r.arrayBuffer()).toString('base64') })
        continue
      }
      const bytes = readFileSync(ref)
      const ext = String(ref).split('.').pop().toLowerCase()
      const mimeType = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png'
      out.push({ mimeType, data: bytes.toString('base64') })
    } catch (error) {
      throw new Error('参考图处理失败（' + String(item).slice(0, 60) + '）：' + String((error && error.message) || error))
    }
  }
  return out
}

/** 从 Gemini 响应里抠出所有内联图片。 */
function extractGeminiImages(parsed) {
  const out = []
  for (const cand of parsed?.candidates || []) {
    for (const part of cand?.content?.parts || []) {
      const inline = part.inlineData || part.inline_data
      if (inline && inline.data) {
        out.push({ mimeType: String(inline.mimeType || inline.mime_type || 'image/png'), data: inline.data })
      }
    }
  }
  return out
}


/** Veo 只认 16:9 / 9:16。 */
function toVeoAspect(size) {
  const a = toAspectRatio(size)
  if (!a) return '16:9'
  const [w, h] = a.split(':').map(Number)
  return h > w ? '9:16' : '16:9'
}

/** Veo 时长只认 4 / 6 / 8；1080p 与 4k 必须 8 秒。 */
function toVeoDuration(duration, resolution) {
  const n = Number(duration)
  if (resolution && /^(1080p|4k)$/i.test(resolution)) return '8'
  if ([4, 6, 8].includes(n)) return String(n)
  return '8'
}

/**
 * 视频：Google Veo（:predictLongRunning + 轮询 operation）
 *
 * Veo 3.1 原生带音轨，参数只有三档时长（4/6/8）、两档比例（16:9/9:16）、
 * 三档分辨率（720p/1080p/4k，后两者锁 8 秒）。延迟 11 秒到 6 分钟，所以要轮询。
 */
export async function generateVeo({ prompt, size, duration, resolution, negative, images, dir, config = {}, signal, writeFile, join: joinFn, cred, log = () => {} }) {
  if (!/veo/i.test(cred.model)) {
    throw new Error('当前配置的模型不是 Veo（' + cred.model + '），出不了视频。'
      + '要出视频请把 model 换成 veo-3.1-generate-preview 之类的视频模型。')
  }
  const base = cred.baseUrl.replace(/\/+$/, '')
  const resolutionOut = config.resolution || resolution || '720p'
  const parameters = {
    aspectRatio: config.aspectRatio || toVeoAspect(size),
    durationSeconds: String(config.duration || toVeoDuration(duration, resolutionOut)),
  }
  if (resolutionOut) parameters.resolution = String(resolutionOut).toLowerCase()
  if (negative) parameters.negativePrompt = negative

  const instance = { prompt }
  const firstFrame = (images || [])[0]
  if (firstFrame && firstFrame.data) {
    instance.image = { bytesBase64Encoded: firstFrame.data, mimeType: firstFrame.mimeType || 'image/png' }
  }

  log('提交 Veo 任务…')
  const submit = await fetch(base + '/models/' + cred.model + ':predictLongRunning', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': cred.apiKey },
    body: JSON.stringify({ instances: [instance], parameters }),
    signal,
  })
  const submitText = await submit.text()
  if (!submit.ok) throw new Error('云 API（Veo）提交失败 HTTP ' + submit.status + '：' + submitText.slice(0, 300))
  let op
  try { op = JSON.parse(submitText) } catch { throw new Error('云 API（Veo）返回的不是 JSON：' + submitText.slice(0, 200)) }
  const opName = op.name
  if (!opName) throw new Error('云 API（Veo）没有返回 operation name：' + submitText.slice(0, 200))

  // 轮询到 done。官方说最长 6 分钟。
  const timeoutSec = Number(config.videoTimeoutSec) || 420
  const deadline = Date.now() + timeoutSec * 1000
  let waited = 0
  let result = null
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 8000))
    waited += 8
    const q = await fetch(base + '/' + opName.replace(/^\/+/, ''), { headers: { 'x-goog-api-key': cred.apiKey }, signal })
    const qText = await q.text()
    if (!q.ok) { if (q.status >= 500) continue; throw new Error('云 API（Veo）查询失败 HTTP ' + q.status + '：' + qText.slice(0, 200)) }
    let state
    try { state = JSON.parse(qText) } catch { continue }
    if (state.error) throw new Error('云 API（Veo）任务出错：' + JSON.stringify(state.error).slice(0, 300))
    if (state.done) { result = state; break }
    if (waited % 40 === 0) log('Veo 生成中… ' + waited + 's')
  }
  if (!result) throw new Error('云 API（Veo）超时（' + timeoutSec + ' 秒）仍未完成')

  const resp = result.response || {}
  const videos = resp.generatedVideos || resp.generated_videos || []
  const first = videos[0] || {}
  const video = first.video || first
  const uri = video.uri || video.videoUri || video.gcsUri
  if (!uri) throw new Error('云 API（Veo）完成了但没有视频地址：' + JSON.stringify(resp).slice(0, 300))

  const dl = await fetch(uri + (uri.includes('?') ? '&' : '?') + 'key=' + encodeURIComponent(cred.apiKey), { signal })
  if (!dl.ok) throw new Error('下载 Veo 视频失败 HTTP ' + dl.status)
  const bytes = Buffer.from(await dl.arrayBuffer())
  const filePath = joinFn(dir, 'cloud-video-' + Date.now() + '.mp4')
  writeFile(filePath, bytes)
  return { files: [{ path: filePath, bytes: bytes.length, format: 'mp4' }], meta: { endpoint: base, model: cred.model, protocol: 'gemini-veo', parameters, waitedSec: waited } }
}

/**
 * 音频：Gemini TTS（generateContent + responseModalities: AUDIO）
 * 默认返回 WAV（16-bit PCM / 24kHz / 单声道）。音色用预置名（Kore / Puck / Zephyr…）。
 */
export async function generateTts({ prompt, voice, dir, config = {}, signal, writeFile, join: joinFn, cred }) {
  if (!/tts|audio/i.test(cred.model)) {
    throw new Error('当前配置的模型不是 TTS（' + cred.model + '），出不了音频。'
      + '要出音频请把 model 换成 gemini-2.5-flash-preview-tts 之类的语音模型。')
  }
  const base = cred.baseUrl.replace(/\/+$/, '')

  const PRESET = ['Kore', 'Puck', 'Zephyr', 'Charon', 'Fenrir', 'Aoede', 'Leda', 'Orus', 'Callirrhoe', 'Autonoe', 'Enceladus', 'Iapetus', 'Umbriel', 'Algieba', 'Despina', 'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Achernar', 'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi', 'Vindemiatrix', 'Sadachbia', 'Sadaltager', 'Sulafat']
  let voiceName = String(config.voice || voice || '').trim()
  if (!PRESET.includes(voiceName)) {
    // 允许用户写中文描述，按关键词挑一个更像的
    const v = voiceName.toLowerCase()
    if (/女|female|温柔|柔和|soft/.test(v)) voiceName = 'Kore'
    else if (/男|male|低沉|旁白/.test(v)) voiceName = 'Charon'
    else if (/活泼|upbeat|兴奋|excitable/.test(v)) voiceName = 'Puck'
    else if (/播报|信息|informative/.test(v)) voiceName = 'Rasalgethi'
    else voiceName = 'Kore'
  }

  const body = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } },
    },
  }
  const res = await fetch(base + '/models/' + cred.model + ':generateContent', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': cred.apiKey },
    body: JSON.stringify(body),
    signal,
  })
  const text = await res.text()
  if (!res.ok) throw new Error('云 API（TTS）HTTP ' + res.status + '：' + text.slice(0, 300))
  let parsed
  try { parsed = JSON.parse(text) } catch { throw new Error('云 API（TTS）返回的不是 JSON：' + text.slice(0, 200)) }
  const got = extractGeminiImages(parsed) // 同样取 inlineData，只是 mime 是 audio
  if (got.length === 0) throw new Error('云 API（TTS）没有返回音频：' + text.slice(0, 200))

  const files = []
  for (const item of got) {
    const ext = /wav/i.test(item.mimeType) ? 'wav' : /mp3/i.test(item.mimeType) ? 'mp3' : 'wav'
    const bytes = Buffer.from(item.data, 'base64')
    const filePath = joinFn(dir, 'cloud-audio-' + Date.now() + '-' + files.length + '.' + ext)
    writeFile(filePath, bytes)
    files.push({ path: filePath, bytes: bytes.length, format: ext })
  }
  return { files, meta: { endpoint: base, model: cred.model, protocol: 'gemini-tts', voice: voiceName } }
}

/**
 * Gemini 协议：POST {baseUrl}/models/{model}:generateContent
 *
 * 适配 Google 的图像模型（gemini-3-pro-image-preview = Nano Banana Pro，
 * gemini-2.5-flash-image = Nano Banana）。和 OpenAI 协议的区别：
 *   - 鉴权用 x-goog-api-key 头
 *   - 数量不是参数：一次调用可能返回多张，靠 parts 里的 inlineData 拿
 *   - 尺寸用 imageConfig.aspectRatio（13 种比例）+ imageConfig.imageSize（1K/2K/4K）
 *   - 参考图直接塞进 contents.parts 的 inlineData，最多 14 张（图生图 / 多图参考 / 编辑）
 */
export async function generateGemini({ prompt, count = 1, size, quality, images, dir, config = {}, signal, writeFile, join: joinFn, cred }) {
  const base = cred.baseUrl.replace(/\/+$/, '')
  const url = base + '/models/' + cred.model + ':generateContent'

  const parts = []
  for (const img of images || []) {
    if (!img || !img.data) continue
    parts.push({ inlineData: { mimeType: img.mimeType || 'image/png', data: img.data } })
  }
  parts.push({ text: prompt })

  const imageConfig = {}
  const aspect = toAspectRatio(config.aspectRatio || size)
  if (aspect) imageConfig.aspectRatio = aspect
  const imageSize = toImageSize(config.imageSize || quality, size)
  if (imageSize) imageConfig.imageSize = imageSize

  const body = {
    contents: [{ parts }],
    generationConfig: {
      responseModalities: ['TEXT', 'IMAGE'],
      ...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {}),
    },
  }

  const rounds = Math.max(1, Math.min(Number(count) || 1, 4))
  const files = []
  for (let round = 0; round < rounds; round++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': cred.apiKey },
      body: JSON.stringify(body),
      signal,
    })
    const text = await res.text()
    if (!res.ok) throw new Error('云 API（Gemini）HTTP ' + res.status + '：' + text.slice(0, 300))

    let parsed
    try { parsed = JSON.parse(text) } catch { throw new Error('云 API 返回的不是 JSON：' + text.slice(0, 200)) }
    const got = extractGeminiImages(parsed)
    if (got.length === 0) {
      const reason = parsed?.candidates?.[0]?.finishReason
        || parsed?.promptFeedback?.blockReason
        || (parsed?.candidates?.[0]?.content?.parts || []).map((p) => p.text).filter(Boolean).join(' ').slice(0, 200)
        || '响应里没有图片'
      throw new Error('云 API（Gemini）没有返回图片：' + String(reason).slice(0, 240))
    }
    for (const item of got) {
      const ext = /jpeg|jpg/i.test(item.mimeType) ? 'jpg' : /webp/i.test(item.mimeType) ? 'webp' : 'png'
      const bytes = Buffer.from(item.data, 'base64')
      const filePath = joinFn(dir, 'cloud-' + Date.now() + '-' + files.length + '.' + ext)
      writeFile(filePath, bytes)
      files.push({ path: filePath, bytes: bytes.length, format: ext })
    }
    if (files.length >= rounds) break
  }

  return {
    files,
    meta: { endpoint: base, model: cred.model, protocol: 'gemini', aspectRatio: aspect, imageSize, refImages: (images || []).length },
  }
}

/**
 * 轻量校验凭据是否真的能用（GET /models，不扣费）。
 *
 * 只判断「有没有填」是不够的：key 可能已经失效，智能体会拿着死 key 去撞 401。
 * 返回 { ok, reason?, status? }：
 *   ok=true            可用（或服务不支持 /models，无法校验但地址可达）
 *   reason=invalid-key 401/403，密钥无效 —— 该向用户要新的
 *   reason=unreachable 网络不通 / 地址写错
 */
export async function verify(config = {}, timeoutMs = 8000) {
  const cred = resolveCredentials(config)
  if (!cred) return { ok: false, reason: 'not-configured' }
  if (!cred.baseUrl) return { ok: false, reason: 'no-base-url' }
  try {
    const protocol = resolveProtocol(cred, config)
    const useApiKeyHeader = config.authStyle === 'api-key'
      || (config.authStyle !== 'bearer' && /openai\.azure\.com|api-version=/i.test(cred.baseUrl))
    const authHeaders = protocol === 'gemini'
      ? { 'x-goog-api-key': cred.apiKey }
      : (useApiKeyHeader ? { 'api-key': cred.apiKey } : { authorization: 'Bearer ' + cred.apiKey })
    const r = await fetch(cred.baseUrl + '/models', { headers: authHeaders, signal: AbortSignal.timeout(timeoutMs) })
    if (r.ok) return { ok: true, status: r.status, source: cred.source }
    if (r.status === 401 || r.status === 403) {
      const body = (await r.text()).slice(0, 160)
      return { ok: false, reason: 'invalid-key', status: r.status, body, source: cred.source }
    }
    if (r.status === 404) return { ok: true, status: r.status, note: '服务不支持 /models，跳过校验', source: cred.source }
    return { ok: false, reason: 'http-' + r.status, status: r.status, source: cred.source }
  } catch (error) {
    return { ok: false, reason: 'unreachable', error: String((error && error.message) || error).slice(0, 140) }
  }
}

/**
 * 判断这条凭据该走哪种协议。
 *   openai —— POST {baseUrl}/images/generations（OpenAI 官方 / Azure / 国内兼容模式 / 第三方）
 *   gemini —— POST {baseUrl}/models/{model}:generateContent（Gemini 3 Pro Image / Nano Banana）
 */
export function resolveProtocol(cred, config = {}) {
  if (config.protocol === 'openai' || config.protocol === 'gemini') return config.protocol
  if (/generativelanguage\.googleapis\.com|aiplatform\.googleapis\.com/i.test(cred.baseUrl)) return 'gemini'
  if (/^gemini[-_]/i.test(cred.model) || /nano[-_]?banana/i.test(cred.model)) return 'gemini'
  if (/^imagen[-_]/i.test(cred.model)) return 'gemini'
  return 'openai'
}

/**
 * 生成图片。返回 { files: [{ path, bytes, format }] }。
 * @throws 未配置凭据 / HTTP 失败 / 响应里没有图
 */
export async function generate(args) {
  const { config = {}, kind = 'image' } = args
  const cred = resolveCredentials(config)
  if (!cred) throw new Error(notConfiguredMessage())
  if (!cred.baseUrl) throw new Error('云 API 通道缺少接口地址：请提供 baseUrl（官方或兼容端点都行）。')
  const provider = detectProvider(cred, config)
  const resolved = await resolveImages(args.images, args.signal)
  const common = { ...args, images: resolved, cred, config }

  if (kind === 'video') {
    if (provider === 'gemini') return generateVeo(common)
    if (provider === 'volcengine') return generateVolcengineVideo(common)
    if (provider === 'dashscope') return generateDashscopeVideo(common)
    if (provider === 'kling') return generateKlingVideo(common)
    throw new Error('当前端点出不了视频（识别为 ' + provider + '）。视频要选一家支持视频的服务：'
      + '火山方舟（Seedance）、阿里百炼（万相）、可灵（Kling）、或 Google Veo。')
  }
  if (kind === 'audio') {
    if (provider === 'gemini') return generateTts(common)
    throw new Error('当前端点出不了音频（识别为 ' + provider + '）。音频目前支持 Google Gemini TTS，'
      + '或用千问办公 / 豆包的客户端通道。')
  }

  if (provider === 'gemini') return generateGemini(common)
  if (resolved.length > 0) {
    throw new Error('当前端点走的是 OpenAI 图片协议，不支持参考图/图生图。'
      + '要图生图请换成 Gemini / Nano Banana 端点（baseUrl 指向 generativelanguage.googleapis.com，'
      + 'model 用 gemini-3-pro-image-preview）。')
  }
  return generateOpenAI({ ...args, cred })
}

/** 未配置时的统一提示。 */
function notConfiguredMessage() {
  return '云 API 通道未配置：需要一个图片接口地址和密钥。'
    + '官方（OpenAI / Gemini）或国内云厂商的兼容端点都行。'
    + '填进 config.relay.baseUrl / apiKey，或写插件目录的 relay.config.json，'
    + '或设环境变量 GPT_IMAGE_BASE_URL / GPT_IMAGE_API_KEY。'
}

/** OpenAI 协议：POST {baseUrl}/images/generations */
export async function generateOpenAI({ prompt, count = 1, size, quality, background, dir, config = {}, signal, writeFile, join: joinFn, cred }) {
  if (!cred) throw new Error(notConfiguredMessage())
  const body = { model: cred.model, prompt, n: Math.max(1, Math.min(Number(count) || 1, 4)), size: normalizeSize(size) }
  if (quality) body.quality = quality
  if (background) body.background = background

  // 鉴权风格：Azure 用 api-key 头，其余用 Bearer；也可以用 config.authStyle 强制指定
  const useApiKeyHeader = config.authStyle === 'api-key'
    || (config.authStyle !== 'bearer' && /openai\.azure\.com|api-version=/i.test(cred.baseUrl))
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json',
    ...(useApiKeyHeader ? { 'api-key': cred.apiKey } : { authorization: 'Bearer ' + cred.apiKey }),
  }
  // 上游偶发 5xx，重试一次再放弃。
  let res, text = ''
  for (let attempt = 1; attempt <= 2; attempt++) {
    res = await fetch(cred.baseUrl + '/images/generations', {
      method: 'POST', headers, body: JSON.stringify(body), signal,
    })
    text = await res.text()
    if (res.ok) break
    if (res.status < 500 || attempt === 2) break
    await new Promise((r) => setTimeout(r, 1500))
  }
  if (!res || !res.ok) throw new Error('云 API HTTP ' + (res ? res.status : '?') + '：' + text.slice(0, 300))

  let parsed
  try { parsed = JSON.parse(text) } catch { throw new Error('云 API 返回的不是 JSON：' + text.slice(0, 200)) }
  const items = Array.isArray(parsed?.data) ? parsed.data : []
  if (items.length === 0) throw new Error('云 API 没有返回图片：' + text.slice(0, 200))

  const files = []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    let bytes
    if (typeof item?.b64_json === 'string' && item.b64_json.length > 0) {
      bytes = Buffer.from(item.b64_json, 'base64')
    } else if (typeof item?.url === 'string' && item.url.length > 0) {
      const r = await fetch(item.url, { signal })
      if (!r.ok) throw new Error('下载生成结果失败 HTTP ' + r.status)
      bytes = Buffer.from(await r.arrayBuffer())
    } else {
      continue
    }
    const name = 'relay-' + Date.now() + '-' + i + '.png'
    const filePath = joinFn(dir, name)
    writeFile(filePath, bytes)
    files.push({ path: filePath, bytes: bytes.length, format: 'png' })
  }
  if (files.length === 0) throw new Error('云 API 返回里没有可用的图片数据')
  return { files, meta: { endpoint: cred.baseUrl, model: cred.model, credentialSource: cred.source } }
}

export { PROVIDER_INFO }
