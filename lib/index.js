/**
 * dsh-image-router —— 多模态生成路由器。
 *
 * 对外暴露三个工具，每个工具各有一条「按优先级降级」的通道链：
 *
 *   generate_image   云 API（OpenAI 兼容）→ 千问办公 → 豆包 → WorkBuddy → ComfyUI
 *   generate_video   千问办公 → 豆包
 *   generate_audio   千问办公 → 豆包
 *
 * 千问办公与豆包都是「CDP 驱动桌面端」，两者都支持图 / 视频 / 音频；
 * 云 API只有 /images/generations，只出图。
 */
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join, basename } from 'node:path'
import { homedir } from 'node:os'
import * as relay from './relay.mjs'
import * as doubao from './doubao-cdp.mjs'
import * as workbuddy from './workbuddy-cdp.mjs'
import * as qianwen from './qianwen-cdp.mjs'
import * as comfyui from './comfyui.mjs'
import { decodeImage, findMarkers, describeBox, buildMarkerInstruction } from './marker-parse.mjs'

export const name = 'tool-image-router'
export const inject = ['tools', 'attachments']

const DEFAULT_DIR = () => join(homedir(), 'Pictures', 'dsh-image-router')
const VIDEO_DIR = () => join(homedir(), 'Videos', 'dsh-image-router')
const AUDIO_DIR = () => join(homedir(), 'Music', 'dsh-image-router')

const CHANNELS = {
  relay: (r) => relay.generate(r),
  qianwen: (r) => qianwen.runTask(r),
  doubao: (r) => doubao.runTask(r),
  workbuddy: (r) => workbuddy.generate(r),
  comfyui: (r) => comfyui.generate(r),
}

/** 每个通道支持哪些产物类型。 */
export const KIND_SUPPORT = {
  relay: ['image', 'video', 'audio'],
  qianwen: ['image', 'video', 'audio'],
  doubao: ['image', 'video', 'audio'],
  workbuddy: ['image'],
  comfyui: ['image'],
}

export const ORDERS = {
  image: ['relay', 'qianwen', 'doubao', 'workbuddy', 'comfyui'],
  video: ['relay', 'qianwen', 'doubao'],
  audio: ['relay', 'qianwen', 'doubao'],
}

/** 按字节判断图片类型，绝不信扩展名（豆包会把 JPEG 字节写成 .png 文件名）。 */
export function sniffImageType(bytes) {
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 8 && b.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png'
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  if (b.length >= 6 && b.subarray(0, 3).toString('latin1') === 'GIF') return 'image/gif'
  return 'image/png'
}

const VIDEO_TYPES = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska' }
const AUDIO_TYPES = { mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', flac: 'audio/flac' }

/** 依次尝试通道，返回第一个成功的。能力不符或报错就跳过并记录。 */
export async function runChannels({ kind, order, request, log }) {
  const attempts = []
  for (const id of order) {
    const fn = CHANNELS[id]
    if (!fn) { attempts.push(id + '(未知通道)'); continue }
    if (!KIND_SUPPORT[id].includes(kind)) { attempts.push(id + '(不支持 ' + kind + ')'); continue }
    try {
      log('尝试通道 ' + id)
      const out = await fn({ ...request, kind })
      return { ...out, channel: id, attempts: [...attempts, id] }
    } catch (error) {
      attempts.push(id + ':' + String((error && error.message) || error).slice(0, 120))
      log('通道 ' + id + ' 失败：' + String((error && error.message) || error).slice(0, 160))
    }
  }
  const err = new Error('所有通道都失败了 —— ' + attempts.join(' | '))
  err.attempts = attempts
  throw err
}

/** 把产物挂进会话。图片用 saveImage；视频/音频若附件服务不支持就退回只给路径。 */
async function publish(ctx, kind, files) {
  const attachments = []
  const notes = []
  for (const f of files) {
    try {
      const bytes = readFileSync(f.path)
      const ext = String(f.format || '').toLowerCase()
      if (kind === 'image') {
        attachments.push(await ctx.attachments.saveImage({ data: bytes, mediaType: sniffImageType(bytes), name: basename(f.path) }))
      } else {
        const mediaType = kind === 'video' ? (VIDEO_TYPES[ext] || 'video/mp4') : (AUDIO_TYPES[ext] || 'audio/mpeg')
        const fn = ctx.attachments.saveVideo || ctx.attachments.saveAudio || ctx.attachments.saveFile
        if (typeof fn === 'function') {
          attachments.push(await fn.call(ctx.attachments, { data: bytes, mediaType, name: basename(f.path) }))
        } else {
          notes.push(basename(f.path) + '：附件服务不支持内嵌 ' + kind + '，文件已保存在磁盘上')
        }
      }
    } catch (error) {
      notes.push(basename(f.path) + '：放进会话失败（' + String((error && error.message) || error).slice(0, 80) + '）')
    }
  }
  return { attachments, note: notes.join('；') }
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    channel: { type: 'string' },
    attempts: { type: 'array', items: { type: 'string' } },
    files: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        properties: { path: { type: 'string' }, bytes: { type: 'number' }, format: { type: 'string' } },
        required: ['path'],
      },
    },
    attachments: { type: 'array', items: { type: 'object', additionalProperties: true } },
    error: { type: 'string' },
    detail: { type: 'string' },
  },
  required: ['ok'],
}

const KIND_LABEL = { image: '图', video: '视频', audio: '音频' }

export function renderResult(value, kind) {
  const label = KIND_LABEL[kind] || '文件'
  if (value && value.ok === true) {
    const files = Array.isArray(value.files) ? value.files : []
    let text = '已用【' + (value.channel || '?') + '】通道生成 ' + files.length + ' 个' + label + '：\n' + files.map((f) => f.path).join('\n')
    if (value.attempts && value.attempts.length > 1) text += '\n（先试了：' + value.attempts.join(' → ') + '）'
    return text
  }
  const reason = value && typeof value.error === 'string' && value.error ? value.error : '未知原因'
  return '生成' + label + '失败：' + reason
}

function registerOne(ctx, spec, config) {
  ctx.tools.register({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => {
        const parts = []
        for (const a of Array.isArray(value && value.attachments) ? value.attachments : []) {
          if (a) parts.push({ type: 'image', attachment: a })
        }
        parts.push({ type: 'text', text: renderResult(value, spec.kind) })
        return parts
      },
    },
    async execute(args, exec) {
      const subject = String((args && args.prompt) || '').trim()
      if (subject.length === 0) return { ok: false, error: 'prompt 不能为空' }

      const dir = typeof (args && args.dir) === 'string' && args.dir.trim()
        ? args.dir.trim()
        : (spec.kind === 'audio' ? AUDIO_DIR() : spec.kind === 'video' ? VIDEO_DIR() : DEFAULT_DIR())
      mkdirSync(dir, { recursive: true })

      let built = spec.buildPrompt(args)
      // 用户在一张参考图上圈/框出要改的位置：解析成坐标，连同标记图一起交给模型
      let markerImages
      let markerInfo
      if (typeof args.marked === 'string' && args.marked.trim()) {
        try {
          const img = decodeImage(args.marked.trim())
          const found = findMarkers(img, { color: args.markerColor })
          const markers = found.markers.map((mk) => ({ ...mk, ...describeBox(mk.bbox, img.width, img.height) }))
          built += buildMarkerInstruction(markers)
          markerImages = [args.marked.trim()]
          markerInfo = markers.map((mk) => ({ index: mk.index, color: mk.color, where: mk.where, span: mk.span, bbox: mk.bbox }))
        } catch (error) {
          return { ok: false, error: '标记图解析失败：' + String((error && error.message) || error) }
        }
      }
      const requested = String((args && args.channel) || 'auto').trim()
      const cfgOrder = (config.orders || {})[spec.kind]
      const order = requested === 'auto' ? (cfgOrder || spec.order) : [requested]

      const notes = []
      const log = (m) => notes.push(m)
      const request = {
        prompt: built,
        count: Math.max(1, Math.min(Number(args && args.count) || 1, 4)),
        size: args && args.size,
        quality: args && args.quality,
        background: args && args.background,
        duration: args && args.duration,
        resolution: args && args.resolution,
        negative: args && args.negative,
        voice: args && args.voice,
        audioKind: args && args.audioKind,
        images: markerImages || (Array.isArray(args && args.images) ? args.images : (args && args.image ? [args.image] : undefined)),
        markers: markerInfo,
        dir,
        config: {
          relay: config.relay || {},
          qianwen: config.qianwen || {},
          doubao: config.doubao || {},
          workbuddy: config.workbuddy || {},
          comfyui: config.comfyui || {},
        },
        signal: exec && exec.signal,
        writeFile: (file, data) => writeFileSync(file, data),
        join,
        log,
      }

      try {
        const result = await runChannels({ kind: spec.kind, order, request, log })
        const published = await publish(ctx, spec.kind, result.files)
        return {
          ok: true,
          channel: result.channel,
          attempts: result.attempts,
          files: result.files.map((f) => ({ path: f.path, bytes: f.bytes, format: f.format })),

          attachments: published.attachments,
          detail: [
            notes.join('\n'),
            markerInfo && markerInfo.length
              ? '解析到 ' + markerInfo.length + ' 处标记：' + markerInfo.map((m) => m.color + '（' + m.where + '）').join('、')
              : '',
            published.note,
          ].filter(Boolean).join('\n'),
        }
      } catch (error) {
        return { ok: false, attempts: (error && error.attempts) || [], error: String((error && error.message) || error), detail: notes.join('\n') }
      }
    },
  })
}

function buildImagePrompt(args) {
  const parts = [String((args && args.prompt) || '').trim()]
  const style = String((args && args.style) || '').trim()
  const composition = String((args && args.composition) || '').trim()
  const negative = String((args && args.negative) || '').trim()
  if (style) parts.push('风格与材质：' + style + '。')
  if (composition) parts.push('构图与镜头：' + composition + '。')
  if (negative) parts.push('不要出现：' + negative + '。')
  parts.push('画面中不要出现任何文字或水印。')
  return parts.join('')
}

function buildVideoPrompt(args) {
  const parts = [String((args && args.prompt) || '').trim()]
  const style = String((args && args.style) || '').trim()
  const camera = String((args && args.camera) || '').trim()
  const negative = String((args && args.negative) || '').trim()
  if (style) parts.push('风格：' + style + '。')
  if (camera) parts.push('运镜：' + camera + '。')
  if (args && args.duration) parts.push('时长约 ' + Number(args.duration) + ' 秒。')
  if (negative) parts.push('不要出现：' + negative + '。')
  parts.push('画面中不要出现任何文字或水印。')
  return parts.join('')
}

function buildAudioPrompt(args) {
  const parts = [String((args && args.prompt) || '').trim()]
  const voice = String((args && args.voice) || '').trim()
  const kindHint = String((args && args.audioKind) || '').trim()
  if (kindHint) parts.push('类型：' + kindHint + '。')
  if (voice) parts.push('音色与风格：' + voice + '。')
  return parts.join('')
}

const IMAGE_DESC = [
  '生成图片，并把结果保存到本地、同时显示在对话里。',
  '',
  '**默认先走云 API**（任何兼容 OpenAI 图片接口的服务，填好 baseUrl + apiKey 即可）；不可用时自动降级到本机千问办公，再到豆包桌面端，再到 WorkBuddy，最后落到本地 ComfyUI。',
  '也可以用 channel 参数点名某一条通道。批量出图建议显式用 comfyui。',
  '',
  '**prompt 要写专业**：按「主体 + 关键细节 + 风格材质 + 光影 + 构图」写完整描述句，别只写几个关键词。',
  '最容易被做坏的地方（文字、水印）用 negative 参数排除。',
].join('\n')

const VIDEO_DESC = [
  '生成视频并保存到本地。',
  '',
  '走本机千问办公的内置媒体生成（文生视频 / 图生视频，4–15 秒、480p 到 4K、横竖比例可选），失败再退到豆包（Seedance 2.5，最长约 30 秒）。',
  '',
  '**注意**：两条通道都需要桌面端带调试口运行，插件会先关掉再带参数拉起它（窗口会闪一下），过程可能几分钟。',
].join('\n')

const AUDIO_DESC = [
  '生成音频并保存到本地。',
  '',
  '走本机千问办公的内置音乐生成（按风格/情绪/乐器描述，可自带歌词，输出 MP3），失败再退到豆包的 text_to_audio_plus / audio_to_audio_plus（人声配音、音乐、音效、环境声）。',
  '',
  '**注意**：两条通道都需要桌面端带调试口运行，插件会先关掉再带参数拉起它（窗口会闪一下）。',
].join('\n')

function apply(ctx, config = {}) {
  registerOne(ctx, {
    name: 'generate_image',
    kind: 'image',
    order: ORDERS.image,
    buildPrompt: buildImagePrompt,
    description: IMAGE_DESC,
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '图片内容，写成完整句：主体 + 关键外观细节 + 风格材质 + 光影氛围。' },
        channel: { type: 'string', enum: ['auto', 'relay', 'qianwen', 'doubao', 'workbuddy', 'comfyui'], description: '走哪条通道，默认 auto 按优先级降级。relay=云 API（OpenAI 兼容图片接口，填 baseUrl + apiKey 即可）；qianwen=千问办公桌面端（零 key，会带调试口重启窗口）；doubao=豆包桌面端（零 key，同样会重启窗口）；workbuddy=WorkBuddy 内置 ImageGen；comfyui=本地 ComfyUI（批量）。' },
        size: { type: 'string', description: '画幅。比例 "1:1" / "2:3"（竖版海报）/ "3:2"（横版），或像素 "1024x1536"。默认 2:3。' },
        count: { type: 'number', description: '生成几张，1–4，默认 1。' },
        style: { type: 'string', description: '风格与材质，如「黏土质感 C4D 渲染」。' },
        composition: { type: 'string', description: '构图与镜头，如「45 度俯视等距视角，浅景深」。' },
        negative: { type: 'string', description: '不要出现的元素，逗号分隔。' },
        quality: { type: 'string', description: '仅云 API 通道：low / medium / high / auto。' },
        background: { type: 'string', description: '仅云 API 通道：transparent 可出透明底。' },
        images: { type: 'array', items: { type: 'string' }, description: '参考图路径或 URL（图生图 / 编辑 / 多图参考）。仅云 API 的 Gemini 端点支持，最多 14 张。' },
        marked: { type: 'string', description: '带标记的图：用户在上面圈/框出要修改的位置。会自动解析成坐标，连同图一起交给模型，只改标记区域。' },
        markerColor: { type: 'string', description: '只认某种颜色的标记：red / blue / green / yellow / magenta / cyan。默认认所有高饱和标记色。' },
        dir: { type: 'string', description: '保存目录，默认 ~/Pictures/dsh-image-router。' },
      },
      required: ['prompt'],
    },
  }, config)

  registerOne(ctx, {
    name: 'generate_video',
    kind: 'video',
    order: ORDERS.video,
    buildPrompt: buildVideoPrompt,
    description: VIDEO_DESC,
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '视频内容，写成完整句：主体动作 + 场景 + 风格 + 光影 + 镜头运动。' },
        channel: { type: 'string', enum: ['auto', 'qianwen', 'doubao'], description: 'auto 默认先 qianwen（千问办公内置视频生成），失败再 doubao（豆包内置视频生成）。' },
        style: { type: 'string', description: '画面风格，如「电影感」「黏土定格动画」。' },
        camera: { type: 'string', description: '运镜，如「缓慢推进」「环绕主体」。' },
        duration: { type: 'number', description: '期望时长（秒）。云 API 的 Veo 只接受 4/6/8；豆包上限约 30 秒。' },
        resolution: { type: 'string', description: '仅云 API：720p / 1080p / 4k（后两档锁 8 秒）。' },
        negative: { type: 'string', description: '不要出现的元素。' },
        dir: { type: 'string', description: '保存目录，默认 ~/Videos/dsh-image-router。' },
      },
      required: ['prompt'],
    },
  }, config)

  registerOne(ctx, {
    name: 'generate_audio',
    kind: 'audio',
    order: ORDERS.audio,
    buildPrompt: buildAudioPrompt,
    description: AUDIO_DESC,
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '音频内容描述。配音就给台词文本；音乐就给风格/情绪/乐器；音效就描述声音本身。' },
        channel: { type: 'string', enum: ['auto', 'qianwen', 'doubao'], description: 'auto 默认先 qianwen（千问办公内置音乐生成），失败再 doubao。' },
        audioKind: { type: 'string', enum: ['配音', '音乐', '音效', '环境声'], description: '要哪一类音频，帮助豆包选对工具。' },
        voice: { type: 'string', description: '音色与风格，如「温柔女声，语速偏慢」「低沉男声旁白」。' },
        dir: { type: 'string', description: '保存目录，默认 ~/Music/dsh-image-router。' },
      },
      required: ['prompt'],
    },
  }, config)
}

export { apply }
