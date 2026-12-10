/**
 * 交付规范 + 尺寸预设 + 中文文字海报模板。
 *
 * 这个模块解决两件事：
 *   1. 「客户说公众号首图 / A3 印刷」时，技能要能直接翻成像素和比例，
 *      而不是让用户自己算 300dpi 是多少像素。
 *   2. 中文文字海报最容易出乱码字，需要一套固定话术把文字“锁死”。
 */
import { join } from 'node:path'

/** 交付尺寸预设。w/h 是成品像素，ratio 是交给模型的画幅。 */
export const SIZE_PRESETS = {
  'wechat-cover': { w: 900, h: 383, ratio: '16:9', label: '公众号首图', note: '微信要求 2.35:1，生成时用 16:9 再裁' },
  'wechat-body': { w: 1080, h: 720, ratio: '3:2', label: '公众号正文配图' },
  'wechat-moments': { w: 1080, h: 1080, ratio: '1:1', label: '朋友圈方图' },
  xiaohongshu: { w: 1080, h: 1440, ratio: '3:4', label: '小红书竖版' },
  story: { w: 1080, h: 1920, ratio: '9:16', label: '竖屏全屏 / 故事' },
  'banner-wide': { w: 1920, h: 1080, ratio: '16:9', label: '横版 Banner' },
  'banner-slim': { w: 1500, h: 500, ratio: '21:9', label: '细长横幅' },
  'poster-a4': { w: 2480, h: 3508, ratio: '2:3', label: 'A4 300dpi（印刷）' },
  'poster-a3': { w: 3508, h: 4961, ratio: '2:3', label: 'A3 300dpi（印刷）' },
  'poster-a2': { w: 4961, h: 7016, ratio: '2:3', label: 'A2 300dpi（印刷）' },
  'card-3x4': { w: 1152, h: 1536, ratio: '3:4', label: '封面 3:4' },
  square: { w: 1024, h: 1024, ratio: '1:1', label: '方版主图' },
  'avatar': { w: 512, h: 512, ratio: '1:1', label: '头像' },
  'ecom-main': { w: 1200, h: 1200, ratio: '1:1', label: '电商主图' },
  'video-16x9': { w: 1920, h: 1080, ratio: '16:9', label: '横版视频 1080p' },
  'video-9x16': { w: 1080, h: 1920, ratio: '9:16', label: '竖版视频 1080p' },
}

/** 按名字或别名取预设。 */
export function resolvePreset(name) {
  if (!name) return null
  const key = String(name).trim().toLowerCase()
  if (SIZE_PRESETS[key]) return { key, ...SIZE_PRESETS[key] }
  // 允许模糊匹配：公众号 → wechat-cover
  const alias = { '公众号': 'wechat-cover', '小红书': 'xiaohongshu', '朋友圈': 'wechat-moments', 'a4': 'poster-a4', 'a3': 'poster-a3', 'a2': 'poster-a2', '竖屏': 'story', '横版': 'banner-wide', '主图': 'ecom-main', '头像': 'avatar' }
  for (const [k, v] of Object.entries(alias)) if (key.includes(k)) return { key: v, ...SIZE_PRESETS[v] }
  return null
}

/** 印刷尺寸 → 模型能接受的像素（超过 4K 的自动降级，避免直接生成超尺寸）。 */
export function toModelSize(preset) {
  if (!preset) return undefined
  const maxSide = Math.max(preset.w, preset.h)
  if (maxSide <= 4096) return preset.w + 'x' + preset.h
  return preset.ratio
}

/**
 * 交付命名：{prefix}-{index}-{slug}.{ext}
 * 设计/运营接手时要能一眼看出是第几张、什么内容。
 */
export function buildFileName({ prefix = 'img', index, slug, kind = 'image', ext = 'png', date = true }) {
  const stamp = date ? new Date().toISOString().slice(0, 10).replace(/-/g, '') : ''
  const safeSlug = String(slug || '').replace(/[\\/:*?"<>|\s]+/g, '-').replace(/-+/g, '-').slice(0, 40).replace(/^-|-$/g, '')
  const seq = String(index).padStart(3, '0')
  return [prefix, stamp, seq, safeSlug].filter(Boolean).join('-') + '.' + ext
}

/** 按交付规范建目录：<root>/<date>/<kind>/ */
export function buildOutDir(root, kind, date = new Date()) {
  const day = date.toISOString().slice(0, 10)
  return join(root, day, kind)
}

/* ------------------------------------------------------------------ *
 * 中文文字海报
 * ------------------------------------------------------------------ */

/**
 * 文字海报的提示词模板。
 *
 * 中文渲染是当前开源/闭源模型最容易崩的地方：出来的字经常是「像字但不是字」。
 * 所以模板要做三件事：把要渲染的文字逐字给全、指定字体与位置、把乱码写进排除项。
 *
 * @param {string} scene 画面描述（背景、主体、氛围）
 * @param {object} textSpec 文字规格
 *   - headline  主标题（必填）
 *   - subhead   副标题
 *   - body      正文/信息行（数组或字符串）
 *   - position  位置：top / center / bottom
 *   - font      字体风格：黑体 / 宋体 / 手写体
 *   - color     文字颜色
 */
export function buildTextPosterPrompt(scene, textSpec = {}) {
  const { headline, subhead, body, position = 'top', font = '黑体', color } = textSpec
  if (!headline) throw new Error('文字海报至少需要一个 headline（主标题）')

  const lines = []
  lines.push(String(scene).trim().replace(/[。.]$/, ''))
  lines.push('')
  lines.push('【必须准确渲染的文字】画面中只允许出现下面这些文字，逐字照抄，不得增删、不得改写、不得出现错别字：')
  lines.push('主标题：「' + headline + '」')
  if (subhead) lines.push('副标题：「' + subhead + '」')
  const bodyList = Array.isArray(body) ? body : (body ? [body] : [])
  bodyList.forEach((line, i) => lines.push('信息行 ' + (i + 1) + '：「' + line + '」'))
  lines.push('')
  lines.push('【排版要求】')
  lines.push('- 字体：' + font + '，笔画完整清晰，边缘干净不糊')
  if (color) lines.push('- 文字颜色：' + color + '，与背景对比明显、可读')
  lines.push('- 位置：' + (position === 'center' ? '画面正中偏上' : position === 'bottom' ? '画面下方留白处' : '画面上方留白处') + '，主标题最大，副标题次之，信息行最小')
  lines.push('- 中文字间距均匀，标点符号使用中文全角')
  lines.push('')
  lines.push('【禁止】')
  lines.push('- 不要出现任何上面没列出的文字')
  lines.push('- 不要出现乱码、伪汉字、缺笔画、镜像字、无意义符号串')
  lines.push('- 不要把文字做成难以辨认的装饰纹理')
  return lines.join('\n')
}

/** 文字海报配套的排除项（给 --negative 用）。 */
export const TEXT_POSTER_NEGATIVE = '乱码文字,伪汉字,错别字,缺笔画,镜像文字,无意义符号,水印,英文乱码,文字重叠,模糊文字'

/** 哪家中文文字渲染最靠谱，给选路用。 */
export const TEXT_RENDER_RANK = [
  { channel: 'relay', provider: 'dashscope', model: 'qwen-image', note: '中文文字渲染最强，海报首选' },
  { channel: 'relay', provider: 'gemini', model: 'gemini-3-pro-image-preview', note: 'Nano Banana Pro 中文也很好，还能多图参考' },
  { channel: 'qianwen', note: '千问办公内置，零 key' },
  { channel: 'relay', provider: 'openai', model: 'gpt-image-1', note: '英文强，中文偶尔崩' },
]

/** 文字海报选路建议。 */
export function recommendTextChannel(doctor) {
  const relayOk = doctor && doctor.relay && doctor.relay.configured
  if (relayOk) return TEXT_RENDER_RANK[0]
  return TEXT_RENDER_RANK[2]
}
