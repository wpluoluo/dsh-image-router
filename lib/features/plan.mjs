#!/usr/bin/env node
/**
 * 意图拆解 —— 把「用户一句话」变成可执行的任务清单。
 *
 * 用户说「帮我做个咖啡店的宣传视频」，背后其实是一组活：
 * 文案 → 主视觉 → 视频 → 配音 → 字幕。技能不该让用户逐条下指令，
 * 而是先拆成任务清单、说清每项用什么通道、大概多久多少钱，再动手。
 *
 * 这个模块只做**结构化建议**，不代替智能体判断：
 * 它给计划，agent 负责跟用户确认和调节。
 *
 * 用法：
 *   node plan.mjs "做个咖啡店宣传视频"
 *   node plan.mjs "出一套新品海报，5 张"
 */
import { probeHardware } from './probe-hardware.mjs'
import { detectHost } from './detect-host.mjs'

/** 意图 → 交付物模板。 */
const INTENTS = {
  poster: {
    label: '图片/海报',
    keywords: ['海报', '封面', '配图', '插图', '主图', 'banner', '图', '画像', 'logo', '图标'],
    deliverables: [{ kind: 'image', purpose: '主视觉' }],
  },
  video: {
    label: '视频',
    keywords: ['视频', '短片', '广告片', '宣传片', 'mv', '动画', '片头'],
    deliverables: [{ kind: 'video', purpose: '成片' }],
  },
  audio: {
    label: '音频',
    keywords: ['配音', '音乐', '音效', '播客', '旁白', 'bgm', '背景音乐', '朗读'],
    deliverables: [{ kind: 'audio', purpose: '音频' }],
  },
  ad: {
    label: '成套广告',
    keywords: ['广告', '推广', '活动', '营销', 'campaign', '一套', '套装', '物料'],
    deliverables: [
      { kind: 'image', purpose: '主视觉海报' },
      { kind: 'video', purpose: '短视频' },
      { kind: 'audio', purpose: '配音/配乐' },
    ],
  },
  edit: {
    label: '改图/编辑',
    keywords: ['改', '换', '修', '去掉', '加一个', '替换', '编辑', '重绘', '调色', '扩图'],
    deliverables: [{ kind: 'image', purpose: '编辑结果' }],
    needs: ['marked'],
  },
  batch: {
    label: '批量出图',
    keywords: ['批量', '一批', '套图', '多张', '几张', '系列'],
    deliverables: [{ kind: 'image', purpose: '批量图' }],
    needs: ['list'],
  },
}

/**
 * 意图加权：操作类动词（改/换/修）和批量信号比「图」这种泛词更能说明用户要干什么，
 * 所以给它们更高权重，否则「把这张图里的猫换成狗」会被判成普通出图。
 */
const INTENT_WEIGHT = { edit: 2.6, batch: 2.2, ad: 1.6, video: 1.2, audio: 1.2, poster: 1 }

/** 按关键词打匹配分。 */
export function detectIntent(input) {
  const text = String(input || '').toLowerCase()
  const scored = []
  for (const [key, spec] of Object.entries(INTENTS)) {
    let score = 0
    for (const kw of spec.keywords) {
      const hits = text.split(kw).length - 1
      if (hits > 0) score += (kw.length > 1 ? 2 : 1) * hits
    }
    score *= INTENT_WEIGHT[key] || 1
    if (score > 0) scored.push({ intent: key, score, label: spec.label })
  }
  // 出现「N 张 / 一套 / 一批」时，批量意图直接压过普通出图
  const count = text.match(/(\d+)\s*(张|个|条|幅)|一套|一批|系列/)
  if (count) {
    const found = scored.find((s) => s.intent === 'batch')
    if (found) found.score += 5
    else scored.push({ intent: 'batch', score: 5, label: INTENTS.batch.label })
  }
  scored.sort((a, b) => b.score - a.score)
  if (scored.length === 0) return { intent: 'poster', score: 0, label: INTENTS.poster.label, guessed: true }
  return scored[0]
}

/** 从一句话里抠出数量、尺寸、比例这类硬参数。 */
export function extractParams(input) {
  const text = String(input || '')
  const out = {}
  const count = text.match(/(\d+)\s*(张|个|条|幅|套)/)
  if (count) out.count = Math.max(1, Math.min(Number(count[1]), 12))
  if (/竖|9:16|2:3|3:4/.test(text)) out.size = '9:16'
  else if (/横|16:9|3:2|4:3/.test(text)) out.size = '16:9'
  else if (/方|1:1|正方形/.test(text)) out.size = '1:1'
  const dur = text.match(/(\d+)\s*秒/)
  if (dur) out.duration = Number(dur[1])
  if (/1080p|高清/i.test(text)) out.resolution = '1080p'
  if (/4k/i.test(text)) out.resolution = '4k'
  return out
}

/**
 * 生成计划：每个交付物配一个推荐通道 + 参数 + 代价说明。
 * 通道选择遵循 SKILL.md 的选路规范，并尊重当前宿主与硬件。
 */
export function planTask(input, opts = {}) {
  const host = opts.host || detectHost()
  const hw = opts.hardware || probeHardware()
  const hit = detectIntent(input)
  const params = extractParams(input)
  const spec = INTENTS[hit.intent] || INTENTS.poster

  const relayConfigured = opts.relayConfigured === true
  const localOk = hw.recommendation.localWorthIt === true

  const deliverables = spec.deliverables.map((d) => {
    let channel = 'relay'
    let why = ''
    if (d.kind === 'image') {
      if (relayConfigured) { channel = 'relay'; why = '云端，质量最好' }
      else if (localOk) { channel = 'comfyui'; why = '本地免费，单张 2–4 分钟' }
      else { channel = 'qianwen'; why = '客户端额度' }
    } else if (d.kind === 'video') {
      channel = relayConfigured ? 'relay' : 'qianwen'
      why = relayConfigured ? '云端视频（Veo / Seedance / 万相 / 可灵）' : '千问办公内置视频'
    } else {
      channel = relayConfigured ? 'relay' : 'qianwen'
      why = relayConfigured ? '云端 TTS' : '千问办公内置音乐/配音'
    }
    return {
      ...d,
      channel,
      why,
      params: {
        ...(d.kind === 'image' && params.size ? { size: params.size } : {}),
        ...(d.kind === 'image' && params.count ? { count: params.count } : {}),
        ...(d.kind === 'video' && params.duration ? { duration: params.duration } : {}),
        ...(d.kind === 'video' && params.resolution ? { resolution: params.resolution } : {}),
      },
    }
  })

  const needs = [...(spec.needs || [])]
  if (!relayConfigured) needs.push('relay-credentials')
  if (hit.intent === 'video' && !relayConfigured && !host.builtinMedia) needs.push('video-capable-channel')

  return {
    input,
    intent: hit.intent,
    intentLabel: hit.label,
    confidence: hit.guessed ? 'low' : 'high',
    host: { host: host.host, strategy: host.strategy },
    hardware: { vramGB: hw.gpu.vramGB, localWorthIt: localOk, bestLocalModel: hw.recommendation.bestLocalModel },
    deliverables,
    needs: [...new Set(needs)],
    nextAction: needs.includes('relay-credentials')
      ? '先向用户要云 API 地址和密钥（或确认走客户端/本地），再按上面清单逐项交付'
      : '按清单逐项交付；先出低成本的（主视觉），确认后再出视频/配音',
  }
}

/* CLI */
const isMain = (() => {
  try { return process.argv[1] && import.meta.url === new URL('file://' + process.argv[1].replace(/\\/g, '/')).href }
  catch { return false }
})()

if (isMain) {
  const input = process.argv.slice(2).filter((x) => !x.startsWith('--')).join(' ')
  if (!input) {
    console.log('用法：node plan.mjs "帮我做个咖啡店宣传视频"')
    process.exitCode = 0
  } else {
    console.log(JSON.stringify(planTask(input), null, 2))
  }
}
