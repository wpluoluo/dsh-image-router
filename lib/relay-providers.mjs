/**
 * 视频/音频的额外协议适配 —— 覆盖国内主流云厂商。
 *
 * 为什么单开一个文件：每家视频接口的任务模型都不一样（提交 → 轮询 → 取地址），
 * 塞进 relay.mjs 会把那个文件撑爆。这里只放「非 OpenAI / 非 Gemini」的协议。
 *
 * 已实现的协议：
 *   volcengine  火山方舟 Seedance —— POST {base}/contents/generations/tasks → 轮询 → 视频 URL
 *   dashscope   阿里百炼 万相   —— POST {base}/services/aigc/video-generation/video-synthesis
 *                                  （必须带 X-DashScope-Async: enable）→ 轮询 {base}/tasks/{id}
 *   kling       可灵 Kling      —— ak/sk 签 JWT → POST /v1/videos/text2video → 轮询
 *
 * 图片不用在这里：火山和百炼的图片接口都兼容 OpenAI 的 /images/generations，
 * 走 relay.mjs 的 openai 分支就行。
 */
import { createHmac } from 'node:crypto'

/* ------------------------------------------------------------------ *
 * 协议识别
 * ------------------------------------------------------------------ */

/**
 * 根据 baseUrl / model / 显式配置判断走哪家。
 * 顺序：显式 > 域名 > 模型名前缀。
 */
export function detectProvider(cred, config = {}) {
  const explicit = String(config.provider || '').toLowerCase()
  if (['openai', 'gemini', 'volcengine', 'dashscope', 'kling'].includes(explicit)) return explicit

  const url = String(cred.baseUrl || '').toLowerCase()
  if (/ark\.cn-beijing\.volces\.com|volces\.com/.test(url)) return 'volcengine'
  if (/dashscope\.aliyuncs\.com|maas\.aliyuncs\.com/.test(url)) return 'dashscope'
  if (/klingai\.com|kling\.ai/.test(url)) return 'kling'
  if (/generativelanguage\.googleapis\.com|aiplatform\.googleapis\.com/.test(url)) return 'gemini'
  if (/api\.openai\.com|openai\.azure\.com/.test(url)) return 'openai'

  const model = String(cred.model || '').toLowerCase()
  if (/seedance|seedream|doubao/.test(model)) return 'volcengine'
  if (/^wan(x|2|3)|wan2\.|cosyvoice|qwen-image|qwen-vl/.test(model)) return 'dashscope'
  if (/^kling|kling-/.test(model)) return 'kling'
  if (/^gemini|nano-?banana|^imagen|^veo|tts/.test(model)) return 'gemini'
  return 'openai'
}

/* ------------------------------------------------------------------ *
 * 公共小工具
 * ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 轮询直到 predicate 为真。返回最后一次的响应体。 */
async function pollUntil({ url, headers, signal, timeoutSec = 420, intervalSec = 6, done, log = () => {}, label = '任务' }) {
  const deadline = Date.now() + timeoutSec * 1000
  let waited = 0
  while (Date.now() < deadline) {
    await sleep(intervalSec * 1000)
    waited += intervalSec
    const res = await fetch(url, { headers, signal })
    const text = await res.text()
    if (!res.ok) { if (res.status >= 500) continue; throw new Error(label + ' 查询失败 HTTP ' + res.status + '：' + text.slice(0, 240)) }
    let body
    try { body = JSON.parse(text) } catch { continue }
    const verdict = done(body)
    if (verdict === true) return body
    if (verdict && typeof verdict === 'object' && verdict.error) throw new Error(label + ' 失败：' + verdict.error)
    if (waited % 60 === 0) log(label + ' 进行中… ' + waited + 's')
  }
  throw new Error(label + ' 超时（' + timeoutSec + ' 秒）')
}

async function download(url, signal, extraHeaders = {}) {
  const res = await fetch(url, { headers: extraHeaders, signal })
  if (!res.ok) throw new Error('下载产物失败 HTTP ' + res.status)
  return Buffer.from(await res.arrayBuffer())
}

/* ------------------------------------------------------------------ *
 * 火山方舟（Seedance 视频）
 * ------------------------------------------------------------------ */

/**
 * 火山视频：POST {base}/contents/generations/tasks
 * body: { model, content: [{type:'text',text}, {type:'image_url',image_url:{url}}] }
 * 查询: GET {base}/contents/generations/tasks/{id} → status=succeeded + content.video_url
 */
export async function generateVolcengineVideo({ prompt, size, duration, resolution, images, negative, dir, config = {}, signal, writeFile, join: joinFn, log = () => {}, cred }) {
  const base = cred.baseUrl.replace(/\/+$/, '')
  const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + cred.apiKey }

  const content = [{ type: 'text', text: prompt + (negative ? '\n不要出现：' + negative : '') }]
  for (const img of images || []) {
    if (!img || !img.data) continue
    content.push({ type: 'image_url', image_url: { url: 'data:' + (img.mimeType || 'image/png') + ';base64,' + img.data } })
  }
  const body = { model: cred.model, content }
  // 火山把尺寸/时长写在提示词里也行，但更稳的是走参数
  if (resolution || size) body.resolution = String(resolution || '').toLowerCase() === '1080p' ? '1080p' : '720p'
  if (duration) body.duration = Number(duration)
  if (config.ratio || size) body.ratio = config.ratio || size

  log('提交火山 Seedance 任务…')
  const submit = await fetch(base + '/contents/generations/tasks', { method: 'POST', headers, body: JSON.stringify(body), signal })
  const submitText = await submit.text()
  if (!submit.ok) throw new Error('火山提交失败 HTTP ' + submit.status + '：' + submitText.slice(0, 300))
  let task
  try { task = JSON.parse(submitText) } catch { throw new Error('火山返回的不是 JSON：' + submitText.slice(0, 200)) }
  const id = task.id || task.task_id || (task.data && task.data.id)
  if (!id) throw new Error('火山没有返回任务 ID：' + submitText.slice(0, 200))

  const timeoutSec = Number(config.videoTimeoutSec) || 600
  const final = await pollUntil({
    url: base + '/contents/generations/tasks/' + id,
    headers, signal, timeoutSec, log, label: '火山视频',
    done: (b) => {
      const st = String(b.status || (b.data && b.data.status) || '')
      if (/fail|error/i.test(st)) return { error: JSON.stringify(b).slice(0, 240) }
      if (/succeed|success/i.test(st) || b.content || (b.data && b.data.content)) return true
      return false
    },
  })

  const contentOut = final.content || (final.data && final.data.content) || {}
  const videoUrl = contentOut.video_url || contentOut.videoUrl || (final.video_url)
  if (!videoUrl) throw new Error('火山任务完成但没有视频地址：' + JSON.stringify(final).slice(0, 300))

  const bytes = await download(videoUrl, signal)
  const filePath = joinFn(dir, 'volc-video-' + Date.now() + '.mp4')
  writeFile(filePath, bytes)
  return { files: [{ path: filePath, bytes: bytes.length, format: 'mp4' }], meta: { provider: 'volcengine', model: cred.model, taskId: id } }
}

/* ------------------------------------------------------------------ *
 * 阿里百炼（万相视频）
 * ------------------------------------------------------------------ */

/**
 * 百炼视频：POST {base}/services/aigc/video-generation/video-synthesis
 * base 形如 https://dashscope.aliyuncs.com/api/v1
 * 必须带 X-DashScope-Async: enable
 * body: { model, input: { prompt, negative_prompt, img_url }, parameters: { resolution, ratio, duration } }
 * → { output: { task_id } }，查询 GET {base}/tasks/{task_id} → output.task_status / video_url
 */
export async function generateDashscopeVideo({ prompt, size, duration, resolution, images, negative, dir, config = {}, signal, writeFile, join: joinFn, log = () => {}, cred }) {
  let base = cred.baseUrl.replace(/\/+$/, '')
  // 允许用户直接填 host，自动补 /api/v1
  if (!/\/api\/v1$/.test(base)) base = base.replace(/\/compatible-mode\/v1$/, '') + '/api/v1'

  const headers = {
    'content-type': 'application/json',
    authorization: 'Bearer ' + cred.apiKey,
    'X-DashScope-Async': 'enable',
  }
  const input = { prompt }
  if (negative) input.negative_prompt = negative
  const firstFrame = (images || [])[0]
  if (firstFrame && firstFrame.data) input.img_url = 'data:' + (firstFrame.mimeType || 'image/png') + ';base64,' + firstFrame.data

  const parameters = {}
  if (resolution) parameters.resolution = String(resolution).toUpperCase().replace('P', 'P')
  if (config.ratio || size) parameters.ratio = config.ratio || (String(size).includes('x') ? undefined : size) || '16:9'
  if (duration) parameters.duration = Number(duration)
  if (parameters.ratio === undefined) delete parameters.ratio

  log('提交百炼万相任务…')
  const submit = await fetch(base + '/services/aigc/video-generation/video-synthesis', {
    method: 'POST', headers, body: JSON.stringify({ model: cred.model, input, parameters }), signal,
  })
  const submitText = await submit.text()
  if (!submit.ok) throw new Error('百炼提交失败 HTTP ' + submit.status + '：' + submitText.slice(0, 300))
  let task
  try { task = JSON.parse(submitText) } catch { throw new Error('百炼返回的不是 JSON：' + submitText.slice(0, 200)) }
  const taskId = task.output && (task.output.task_id || task.output.taskId)
  if (!taskId) throw new Error('百炼没有返回 task_id：' + submitText.slice(0, 240))

  const timeoutSec = Number(config.videoTimeoutSec) || 600
  const final = await pollUntil({
    url: base + '/tasks/' + taskId,
    headers, signal, timeoutSec, log, label: '百炼视频',
    done: (b) => {
      const out = b.output || {}
      const st = String(out.task_status || '')
      if (/FAILED|CANCELED|UNKNOWN/i.test(st)) return { error: JSON.stringify(out).slice(0, 240) }
      if (/SUCCEEDED/i.test(st)) return true
      return false
    },
  })

  const out = final.output || {}
  const videoUrl = out.video_url || (out.results && out.results[0] && out.results[0].url)
  if (!videoUrl) throw new Error('百炼任务完成但没有视频地址：' + JSON.stringify(out).slice(0, 300))

  const bytes = await download(videoUrl, signal)
  const filePath = joinFn(dir, 'dashscope-video-' + Date.now() + '.mp4')
  writeFile(filePath, bytes)
  return { files: [{ path: filePath, bytes: bytes.length, format: 'mp4' }], meta: { provider: 'dashscope', model: cred.model, taskId } }
}

/* ------------------------------------------------------------------ *
 * 可灵（Kling）
 * ------------------------------------------------------------------ */

/** 可灵用 accessKey + secretKey 签 JWT（HS256），不是普通 Bearer key。 */
export function klingJwt(accessKey, secretKey, ttlSec = 1800) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const header = b64({ alg: 'HS256', typ: 'JWT' })
  const payload = b64({ iss: accessKey, exp: now + ttlSec, nbf: now - 5 })
  const sign = createHmac('sha256', secretKey).update(header + '.' + payload).digest('base64url')
  return header + '.' + payload + '.' + sign
}

/**
 * 可灵视频：POST {base}/videos/text2video（有参考图时走 image2video）
 * 查询：GET {base}/videos/text2video/{task_id}
 */
export async function generateKlingVideo({ prompt, size, duration, images, negative, dir, config = {}, signal, writeFile, join: joinFn, log = () => {}, cred }) {
  const ak = config.accessKey || process.env.KLING_ACCESS_KEY
  const sk = config.secretKey || process.env.KLING_SECRET_KEY
  if (!ak || !sk) throw new Error('可灵需要 accessKey + secretKey（不是普通 API key）：填 config.relay.accessKey / secretKey，或设 KLING_ACCESS_KEY / KLING_SECRET_KEY')

  const base = (cred.baseUrl || 'https://api-beijing.klingai.com').replace(/\/+$/, '').replace(/\/v1$/, '')
  const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + klingJwt(ak, sk) }

  const hasImage = (images || []).some((i) => i && i.data)
  const endpoint = hasImage ? '/v1/videos/image2video' : '/v1/videos/text2video'
  const body = {
    model_name: cred.model,
    prompt,
    cfg_scale: config.cfgScale || 0.5,
    mode: config.mode || 'std',
    duration: String(duration || 5),
    aspect_ratio: String(size || '16:9').includes('9:16') ? '9:16' : '16:9',
  }
  if (negative) body.negative_prompt = negative
  if (hasImage) { body.image = (images || []).find((i) => i && i.data).data; }

  log('提交可灵任务…')
  const submit = await fetch(base + endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal })
  const submitText = await submit.text()
  if (!submit.ok) throw new Error('可灵提交失败 HTTP ' + submit.status + '：' + submitText.slice(0, 300))
  let parsed
  try { parsed = JSON.parse(submitText) } catch { throw new Error('可灵返回的不是 JSON：' + submitText.slice(0, 200)) }
  const taskId = (parsed.data && parsed.data.task_id) || parsed.task_id
  if (!taskId) throw new Error('可灵没有返回 task_id：' + submitText.slice(0, 240))

  const timeoutSec = Number(config.videoTimeoutSec) || 600
  const final = await pollUntil({
    url: base + endpoint + '/' + taskId,
    headers, signal, timeoutSec, log, label: '可灵视频',
    done: (b) => {
      const d = b.data || {}
      const st = String(d.task_status || '')
      if (/failed/i.test(st)) return { error: JSON.stringify(d).slice(0, 240) }
      if (/succeed/i.test(st)) return true
      return false
    },
  })

  const d = final.data || {}
  const videoUrl = (d.task_result && d.task_result.videos && d.task_result.videos[0] && d.task_result.videos[0].url)
    || (d.task_result && d.task_result.videos && d.task_result.videos[0] && d.task_result.videos[0].video_url)
  if (!videoUrl) throw new Error('可灵任务完成但没有视频地址：' + JSON.stringify(d).slice(0, 300))

  const bytes = await download(videoUrl, signal)
  const filePath = joinFn(dir, 'kling-video-' + Date.now() + '.mp4')
  writeFile(filePath, bytes)
  return { files: [{ path: filePath, bytes: bytes.length, format: 'mp4' }], meta: { provider: 'kling', model: cred.model, taskId } }
}

/* ------------------------------------------------------------------ *
 * 能力矩阵
 * ------------------------------------------------------------------ */

/** 每家能出什么、需要什么凭据。给 --doctor 和报错用。 */
export const PROVIDER_INFO = {
  openai: { label: 'OpenAI 兼容（OpenAI / Azure / 百炼兼容模式 / 火山图片 / 中转）', kinds: ['image'], auth: 'Bearer 或 api-key' },
  gemini: { label: 'Google Gemini（Nano Banana 图片 / Veo 视频 / TTS 音频）', kinds: ['image', 'video', 'audio'], auth: 'x-goog-api-key' },
  volcengine: { label: '火山方舟（Seedream 图片 / Seedance 视频）', kinds: ['image', 'video'], auth: 'Bearer' },
  dashscope: { label: '阿里百炼（万相图片 / 万相视频）', kinds: ['image', 'video'], auth: 'Bearer + X-DashScope-Async' },
  kling: { label: '可灵 Kling（文生/图生视频）', kinds: ['image', 'video'], auth: 'ak/sk 签 JWT' },
}
