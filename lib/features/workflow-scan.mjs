/**
 * 本地工作流盘点 —— 让智能体自己知道「这台机器现在能跑什么」。
 *
 * 用户说「做个视频」时，不该反问「你把工作流文件给我」。
 * 应该自己扫一遍 ComfyUI 的工作流目录：
 *   1. 哪些是 API 格式（能直接提交）
 *   2. 每个是出图、出视频还是出音频
 *   3. 它依赖哪些模型，本地有没有
 *   4. 结论：能跑 / 缺哪个模型（缺的必须经用户同意才下载）
 *
 * 绝不自动下载模型 —— 动辄十几 G，必须用户点头。
 */
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs'
import { join, basename, dirname } from 'node:path'

/** 从工作流节点里抠出它依赖的模型。 */
const MODEL_INPUTS = {
  UNETLoader: ['unet_name', 'model_name'],
  CheckpointLoaderSimple: ['ckpt_name'],
  CheckpointLoader: ['ckpt_name'],
  CLIPLoader: ['clip_name'],
  DualCLIPLoader: ['clip_name1', 'clip_name2'],
  VAELoader: ['vae_name'],
  LoraLoader: ['lora_name'],
  LoraLoaderModelOnly: ['lora_name'],
  UpscaleModelLoader: ['model_name'],
  ControlNetLoader: ['control_net_name'],
  CLIPVisionLoader: ['clip_name'],
  AudioEncoderLoader: ['audio_encoder_name'],
}

/** 从 class_type 和文件名判断产物类型。 */
export function classifyWorkflow(path, graph) {
  const name = basename(path).toLowerCase()
  const types = new Set(Object.values(graph).map((n) => String((n && n.class_type) || '').toLowerCase()))
  const all = [...types].join(' ')

  // 视频：这些节点或模型名出现就是视频工作流
  const VIDEO_HINTS = /wanvideo|wan2|ltx|svd|stablevideo|animatediff|cogvideo|hunyuanvideo|cosmos|mochi|videohelper|savevideo|vhs_|image2video|text2video/i
  const AUDIO_HINTS = /audio|tts|voice|music|ace_?step|vibevoice/i

  if (VIDEO_HINTS.test(all) || VIDEO_HINTS.test(name)) return 'video'
  if (AUDIO_HINTS.test(all) || AUDIO_HINTS.test(name)) return 'audio'
  return 'image'
}

/** 提取工作流依赖的模型名。 */
export function extractModels(graph) {
  const models = []
  for (const [nodeId, node] of Object.entries(graph)) {
    const cls = String((node && node.class_type) || '')
    const fields = MODEL_INPUTS[cls]
    if (!fields) continue
    for (const f of fields) {
      const v = node.inputs && node.inputs[f]
      if (typeof v === 'string' && v.length > 0) {
        models.push({ name: v, node: cls, nodeId })
      }
    }
  }
  return models
}

/** 建一个「本地已有模型」的索引：文件名 → 所在子目录。 */
export function indexLocalModels(modelsRoot) {
  const index = new Map()
  if (!modelsRoot || !existsSync(modelsRoot)) return index
  const walk = (dir, depth) => {
    if (depth > 2) return
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.isDirectory()) { walk(full, depth + 1); continue }
      if (!/\.(safetensors|gguf|ckpt|sft|pt|pth|bin)$/i.test(e.name)) continue
      let size = 0
      try { size = statSync(full).size } catch { /* 忽略 */ }
      index.set(e.name.toLowerCase(), { name: e.name, dir: basename(dirname(full)), gb: +(size / 1e9).toFixed(2) })
    }
  }
  walk(modelsRoot, 0)
  return index
}

/** 判断一个文件是不是 API 格式工作流。 */
function isApiGraph(data) {
  if (!data || typeof data !== 'object') return false
  if (Array.isArray(data.nodes)) return false
  const values = Object.values(data).filter((v) => v && typeof v === 'object' && typeof v.class_type === 'string')
  return values.length >= 2
}

/** 工作流搜索目录（从 ComfyUI 目录向上找，兼容多种安装布局）。 */
export function workflowDirs(comfyHome) {
  const dirs = []
  if (!comfyHome) return dirs
  let cur = comfyHome
  for (let i = 0; i < 5; i++) {
    dirs.push(join(cur, 'workflows'))
    dirs.push(join(cur, 'ComfyUI-Batch', 'workflows'))
    const up = dirname(cur)
    if (up === cur) break
    cur = up
  }
  dirs.push(join(comfyHome, 'user', 'default', 'workflows'))
  return [...new Set(dirs)].filter((d) => existsSync(d))
}

/**
 * 扫描本地全部工作流，标注类型与依赖是否齐全。
 * @returns {Array} [{ path, name, kind, models, missing, runnable, apiFormat }]
 */
export function scanWorkflows(comfyHome, modelsRoot) {
  const local = indexLocalModels(modelsRoot)
  const seen = new Set()
  const out = []

  for (const dir of workflowDirs(comfyHome)) {
    let files = []
    try { files = readdirSync(dir).filter((f) => f.endsWith('.json')) } catch { continue }
    for (const f of files) {
      const full = join(dir, f)
      if (seen.has(full)) continue
      seen.add(full)
      let data
      try { data = JSON.parse(readFileSync(full, 'utf8')) } catch { continue }
      if (!isApiGraph(data)) continue

      const models = extractModels(data)
      const missing = models.filter((m) => !local.has(m.name.toLowerCase()))
      out.push({
        path: full,
        name: basename(full),
        dir,
        kind: classifyWorkflow(full, data),
        models: models.map((m) => ({ ...m, exists: local.has(m.name.toLowerCase()), sizeGB: local.has(m.name.toLowerCase()) ? local.get(m.name.toLowerCase()).gb : null })),
        missing: missing.map((m) => m.name),
        runnable: missing.length === 0,
        apiFormat: true,
      })
    }
  }

  // 能跑的排前面，同类型里模型齐全的优先
  out.sort((a, b) => (b.runnable ? 1 : 0) - (a.runnable ? 1 : 0) || a.missing.length - b.missing.length)
  return out
}

/**
 * 按需求挑一个工作流。
 * 规则：先看能不能跑（模型齐），再看类型对不对，最后看名字像不像主力模型。
 */
export function pickWorkflow(workflows, { kind = 'image' } = {}) {
  const same = workflows.filter((w) => w.kind === kind)
  if (same.length === 0) return { workflow: null, reason: '本地没有 ' + kind + ' 工作流' }

  const runnable = same.filter((w) => w.runnable)
  if (runnable.length > 0) {
    const PRIMARY = /z.?image|turbo|sdxl|flux|wan2|ltx/i
    runnable.sort((a, b) => (PRIMARY.test(b.name) ? 1 : 0) - (PRIMARY.test(a.name) ? 1 : 0))
    return { workflow: runnable[0], reason: '模型齐全，可直接跑' }
  }

  // 都缺模型：选缺得最少的，把要下什么告诉用户
  same.sort((a, b) => a.missing.length - b.missing.length)
  const best = same[0]
  return {
    workflow: best,
    reason: '本地缺模型，需要用户同意后下载',
    needConsent: true,
    missing: best.missing,
  }
}
