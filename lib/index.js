/**
 * DSH 插件入口 —— 只做三件事：注册工具、解析参数、把结果挂进会话。
 *
 * 真正的路由在 core/router.mjs（走 registry 自动发现的 providers），
 * 这里不再自己维护通道表，也不再认识任何具体服务。
 *
 * 这样做的目的：CLI 和会话内工具走同一条链路，行为一致。
 */
import { mkdirSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs'
import { join, basename } from 'node:path'
import { homedir } from 'node:os'
import { runRoute } from './core/router.mjs'
import { orderFor, preferenceFromText } from './core/policy.mjs'
import { capabilities } from './core/registry.mjs'
import { classifyError, explainError } from './core/contract.mjs'
import { probeHardware } from './features/probe-hardware.mjs'
import { detectHost } from './features/detect-host.mjs'
import { cacheKey, getCached, setCached } from './features/cache.mjs'
import { logEvent } from './features/logger.mjs'
import { loadCharacter, applyCharacter } from './features/character.mjs'
import { resolvePreset, toModelSize, buildTextPosterPrompt, TEXT_POSTER_NEGATIVE } from './features/presets.mjs'
import { decodeImage, findMarkers, describeBox, buildMarkerInstruction } from './features/marker-parse.mjs'

export const name = 'tool-image-router'
export const inject = ['tools', 'attachments']

const IMAGE_DIR = () => join(homedir(), 'Pictures', 'dsh-image-router')
const VIDEO_DIR = () => join(homedir(), 'Videos', 'dsh-image-router')
const AUDIO_DIR = () => join(homedir(), 'Music', 'dsh-image-router')

/** 按字节判断图片类型，绝不信扩展名（有些服务把 JPEG 写成 .png）。 */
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

/** 把产物挂进会话。 */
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
        if (typeof fn === 'function') attachments.push(await fn.call(ctx.attachments, { data: bytes, mediaType, name: basename(f.path) }))
        else notes.push(basename(f.path) + '：附件服务不支持内嵌 ' + kind + '，文件已保存')
      }
    } catch (error) {
      notes.push(basename(f.path) + '：放进会话失败（' + String((error && error.message) || error).slice(0, 80) + '）')
    }
  }
  return { attachments, note: notes.join('；') }
}

const OUTPUT_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    channel: { type: 'string' },
    attempts: { type: 'array', items: { type: 'object', additionalProperties: true } },
    files: { type: 'array', items: { type: 'object', additionalProperties: true } },
    attachments: { type: 'array', items: { type: 'object', additionalProperties: true } },
    error: { type: 'string' },
    detail: { type: 'string' },
    cached: { type: 'boolean' },
  },
  required: ['ok'],
}

const KIND_LABEL = { image: '图', video: '视频', audio: '音频' }

export function renderResult(value, kind) {
  const label = KIND_LABEL[kind] || '文件'
  if (value && value.ok === true) {
    const files = Array.isArray(value.files) ? value.files : []
    let text = '已用【' + (value.channel || '?') + '】通道生成 ' + files.length + ' 个' + label
      + (value.cached ? '（缓存命中，未重新生成）' : '') + '：\n' + files.map((f) => f.path).join('\n')
    const tried = (value.attempts || []).filter((a) => a && a.status && a.status !== 'ok')
    if (tried.length > 0) text += '\n（先试过：' + tried.map((a) => a.id + ' ' + a.status).join(' → ') + '）'
    return text
  }
  return '生成' + label + '失败：' + ((value && value.error) || '未知原因')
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

      const kind = spec.kind
      const dir = typeof (args && args.dir) === 'string' && args.dir.trim()
        ? args.dir.trim()
        : (kind === 'audio' ? AUDIO_DIR() : kind === 'video' ? VIDEO_DIR() : IMAGE_DIR())
      mkdirSync(dir, { recursive: true })

      const notes = []
      const log = (m) => notes.push(m)
      const startedAt = Date.now()

      // 尺寸预设 / 文字海报
      const preset = resolvePreset(args.preset)
      let prompt = spec.buildPrompt(args)
      let negative = args.negative
      if (args.text) {
        const [headline, subhead, bodyRaw] = String(args.text).split('|')
        prompt = buildTextPosterPrompt(args.prompt || headline, {
          headline: headline || '标题', subhead,
          body: bodyRaw ? String(bodyRaw).split(';').filter(Boolean) : undefined,
          position: args.textPosition || 'top',
        })
        negative = [negative, TEXT_POSTER_NEGATIVE].filter(Boolean).join(',')
      }

      // 标记改图
      let images = Array.isArray(args.images) ? args.images : (args.image ? [args.image] : undefined)
      let markers
      if (typeof args.marked === 'string' && args.marked.trim()) {
        try {
          const img = decodeImage(args.marked.trim())
          const found = findMarkers(img, { color: args.markerColor })
          markers = found.markers.map((mk) => ({ ...mk, ...describeBox(mk.bbox, img.width, img.height) }))
          prompt += buildMarkerInstruction(markers)
          images = [args.marked.trim()]
        } catch (error) {
          return { ok: false, error: '标记图解析失败：' + String((error && error.message) || error) }
        }
      }

      // 角色档案
      if (args.character) {
        const char = loadCharacter(args.character)
        if (!char) return { ok: false, error: '找不到角色档案：' + args.character }
        const applied = applyCharacter(char, { prompt, images, seed: args.seed, negative })
        prompt = applied.prompt
        images = applied.images
        args.seed = applied.seed
        negative = applied.negative
      }

      // 缓存
      const ck = cacheKey({ kind, prompt, size: args.size, count: args.count, duration: args.duration, channel: args.channel, images })
      if (args.cache !== false) {
        const hit = getCached(ck)
        if (hit) {
          const published = await publish(ctx, kind, hit.files)
          return { ok: true, channel: hit.channel, files: hit.files, attachments: published.attachments, cached: true, detail: '缓存命中' }
        }
      }

      const host = detectHost()
      const order = spec.order({ args, config, host })
      const budgetLabel = args.budget

      try {
        const result = await runRoute({
          kind,
          order,
          request: {
            prompt,
            count: Math.max(1, Math.min(Number(args.count) || 1, 8)),
            size: args.size || (preset ? toModelSize(preset) : undefined),
            quality: args.quality,
            duration: args.duration,
            resolution: args.resolution,
            negative,
            voice: args.voice,
            audioKind: args.audioKind,
            images,
            seed: args.seed,
            mask: args.mask,
            dir,
            config: {
              relay: config.relay || {},
              ...Object.fromEntries(Object.entries(config).filter(([k]) => k !== 'relay' && k !== 'orders')),
            },
            signal: exec && exec.signal,
            writeFile: (file, data) => writeFileSync(file, data),
            join,
            log,
          },
          log,
        })

        if (args.cache !== false) setCached(ck, { files: result.files, channel: result.channel, cost: result.cost || 0 })
        logEvent({ event: 'tool-generate', kind, channel: result.channel, prompt, files: result.files.length, elapsedMs: Date.now() - startedAt })

        const published = await publish(ctx, kind, result.files)
        return {
          ok: true,
          channel: result.channel,
          attempts: result.attempts,
          files: result.files,
          attachments: published.attachments,
          detail: [
            notes.join('\n'),
            markers && markers.length ? '解析到 ' + markers.length + ' 处标记：' + markers.map((m) => m.color + '（' + m.where + '）').join('、') : '',
            published.note,
          ].filter(Boolean).join('\n'),
        }
      } catch (error) {
        const type = (error && error.type) || classifyError(error)
        logEvent({ event: 'tool-fail', kind, prompt, errorType: type, error: String((error && error.message) || error).slice(0, 200) })
        return {
          ok: false,
          attempts: (error && error.attempts) || [],
          error: explainError(type, String((error && error.message) || error)),
          detail: notes.join('\n'),
        }
      }
    },
  })
}

/**
 * 选路：显式 channel 优先；否则按策略排（省钱优先 / 跳过宿主自己那条）。
 * 只依赖 core/policy，不认识任何具体服务。
 */
export function buildOrder({ kind, args, host }) {
  const requested = String((args && args.channel) || 'auto')
  if (requested !== 'auto') return [requested]
  const skip = host && host.avoidChannel ? [host.avoidChannel] : []
  const pref = preferenceFromText(String((args && args.prompt) || ''))
  return orderFor({ kind, costFirst: pref === 'cost', qualityFirst: pref === 'quality', skip })
}

/** 三个工具共用的 order 计算。 */
function orderForKind(kind) {
  return ({ args, config, host }) => buildOrder({ kind, args, host })
}

const IMAGE_DESC = [
  '生成图片，保存到本地并显示在对话里。',
  '',
  '按优先级自动挑通道：云 API（OpenAI 兼容 / Gemini）→ 千问办公 → 豆包 → WorkBuddy → 本地 ComfyUI。',
  '也可以用 channel 参数点名某一条。',
  '',
  '**prompt 要写专业**：主体 + 关键细节 + 风格材质 + 光影 + 构图。',
].join('\n')

const VIDEO_DESC = [
  '生成视频并保存到本地。',
  '',
  '云 API 支持 Google Veo / 火山 Seedance / 阿里百炼万相 / 可灵 Kling；也可以走本机千问办公或豆包。',
  '首帧图生视频用 firstFrame 参数。',
].join('\n')

const AUDIO_DESC = [
  '生成音频并保存到本地。',
  '',
  '云 API 支持 Google Gemini TTS / 阿里百炼 CosyVoice / 火山语音合成；也可以走千问办公或豆包。',
].join('\n')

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
  if (String((args && args.camera) || '').trim()) parts.push('运镜：' + args.camera + '。')
  if (String((args && args.style) || '').trim()) parts.push('风格：' + args.style + '。')
  if (args && args.duration) parts.push('时长约 ' + Number(args.duration) + ' 秒。')
  return parts.join('')
}

function buildAudioPrompt(args) {
  const parts = [String((args && args.prompt) || '').trim()]
  if (String((args && args.audioKind) || '').trim()) parts.push('类型：' + args.audioKind + '。')
  if (String((args && args.voice) || '').trim()) parts.push('音色与风格：' + args.voice + '。')
  return parts.join('')
}

const CHANNEL_ENUM = ['auto', 'gemini', 'openai-images', 'volcengine', 'dashscope', 'kling',
  'dashscope-tts', 'volcengine-tts', 'qianwen', 'doubao', 'workbuddy', 'comfyui']

export function apply(ctx, config = {}) {
  // 打点：用于确认插件是否被重载（热重载验证）
  try {
    const dir = join(homedir(), '.dsh', 'image-router', 'logs')
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'plugin-apply.jsonl'), JSON.stringify({ at: new Date().toISOString(), pid: process.pid, entry: 'index.js', version: 2 }) + '\n')
  } catch { /* 打点失败不影响功能 */ }

  registerOne(ctx, {
    name: 'generate_image',
    kind: 'image',
    order: orderForKind('image'),
    buildPrompt: buildImagePrompt,
    description: IMAGE_DESC,
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '图片内容，写成完整句：主体 + 细节 + 风格材质 + 光影氛围。' },
        channel: { type: 'string', enum: CHANNEL_ENUM, description: '指定通道，默认 auto 按优先级自动选。' },
        size: { type: 'string', description: '画幅：1:1 / 2:3 / 3:2 / 16:9，或像素 1024x1536。' },
        count: { type: 'number', description: '生成几张，1–8。' },
        style: { type: 'string', description: '风格与材质。' },
        composition: { type: 'string', description: '构图与镜头。' },
        negative: { type: 'string', description: '不要出现的元素。' },
        images: { type: 'array', items: { type: 'string' }, description: '参考图路径或 URL（图生图/编辑，Gemini 端点最多 14 张）。' },
        marked: { type: 'string', description: '带标记的图：圈/框出要改的位置，会自动解析坐标。' },
        markerColor: { type: 'string', description: '只认某种颜色的标记：red/blue/green/yellow/magenta/cyan。' },
        mask: { type: 'string', description: '重绘遮罩图路径（白=可改，黑=保留）。' },
        character: { type: 'string', description: '角色档案 id：固定参考图+种子+描述，保证同一角色多张一致。' },
        seed: { type: 'number', description: '固定种子。' },
        preset: { type: 'string', description: '交付尺寸预设：wechat-cover / xiaohongshu / poster-a3 等。' },
        text: { type: 'string', description: '文字海报："主标题|副标题|信息行1;信息行2"，会锁定文字防乱码。' },
        cache: { type: 'boolean', description: '是否使用缓存，默认 true。' },
        dir: { type: 'string', description: '保存目录。' },
      },
      required: ['prompt'],
    },
  }, config)

  registerOne(ctx, {
    name: 'generate_video',
    kind: 'video',
    order: orderForKind('video'),
    buildPrompt: buildVideoPrompt,
    description: VIDEO_DESC,
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '视频内容：主体动作 + 场景 + 风格 + 光影 + 运镜。' },
        channel: { type: 'string', enum: CHANNEL_ENUM, description: '指定通道。' },
        size: { type: 'string', description: '比例：16:9 / 9:16。' },
        duration: { type: 'number', description: '时长（秒）。Veo 只接受 4/6/8。' },
        resolution: { type: 'string', description: '720p / 1080p / 4k（部分通道）。' },
        style: { type: 'string', description: '画面风格。' },
        camera: { type: 'string', description: '运镜。' },
        negative: { type: 'string', description: '不要出现的元素。' },
        firstFrame: { type: 'string', description: '首帧图路径（图生视频）。' },
        dir: { type: 'string', description: '保存目录。' },
      },
      required: ['prompt'],
    },
  }, config)

  registerOne(ctx, {
    name: 'generate_audio',
    kind: 'audio',
    order: orderForKind('audio'),
    buildPrompt: buildAudioPrompt,
    description: AUDIO_DESC,
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '音频内容：台词、音乐描述或音效描述。' },
        channel: { type: 'string', enum: CHANNEL_ENUM, description: '指定通道。' },
        audioKind: { type: 'string', enum: ['配音', '音乐', '音效', '环境声'], description: '音频类型。' },
        voice: { type: 'string', description: '音色：Kore / Puck / 或中文描述。' },
        dir: { type: 'string', description: '保存目录。' },
      },
      required: ['prompt'],
    },
  }, config)
}
