#!/usr/bin/env node
/**
 * 硬件探测 + 模型适配判定（跨平台）。
 *
 * 目的：**不要拿跑不动的模型去建议用户**，而且这条判断换台机器也要成立。
 * 所以所有「本机事实」都从 platform.mjs 探测，不写死路径和显存。
 *
 * 判定依据（都是可验证的量）：
 *   - 显存：Windows 读注册表 64 位值（WMI 的 AdapterRAM 会截断成 4GB）、
 *     Linux 走 nvidia-smi / rocm-smi、macOS 走 system_profiler；读不到就是 null，不瞎猜。
 *   - 权重体积：直接 stat 已装模型文件。
 *   - 峰值驻留估算：扩散模型权重 + VAE + 约 1.2GB 激活余量。
 *     ComfyUI 会分阶段加载，所以「权重 + 编码器」超显存不必然跑不动，但会退化成
 *     PCIe 流式搬运 —— 8GB 卡实测：Z-Image bf16 单张 22 分钟，换 int8 后 106–268 秒。
 *
 * 用法：
 *   node probe-hardware.mjs            # 打印 JSON
 *   node probe-hardware.mjs --brief    # 只打印结论
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { totalmem, freemem } from 'node:os'
import { readVramGB, readGpuName, findComfyUI, findModelsRoot, PLATFORM } from './platform.mjs'

/**
 * 模型需求表（2026 年主流开源生图模型）。
 *
 * weightsGB   扩散模型权重体积
 * encodersGB  配套文本编码器
 * vaeGB       VAE
 * measured    实测结论（带 measuredOn 标注是在多少显存的卡上测的；
 *             换到不同显存的机器上会自动退回按体积估算，不会误用别人的结论）
 */
const MODEL_CATALOG = [
  { id: 'z-image-turbo-int8', name: 'Z-Image Turbo（int8 量化）', weightsGB: 6.2, encodersGB: 5.63, vaeGB: 0.34, measured: 'ok', measuredOn: 8, note: '8GB 卡实测 106–268 秒/张，是这一档的甜点' },
  { id: 'z-image-turbo-bf16', name: 'Z-Image Turbo（bf16 全精度）', weightsGB: 12.31, encodersGB: 8.04, vaeGB: 0.34, measured: 'no', measuredOn: 8, note: '8GB 卡实测 22 分 06 秒/张，不要推荐' },
  { id: 'qwen-image-2.1-int8', name: 'Qwen-Image 2.1（int8）', weightsGB: 7.26, encodersGB: 6.31, vaeGB: 0.68, note: '中文文字渲染强；8GB 卡偏紧，16GB 起才舒服' },
  { id: 'qwen-image-2512', name: 'Qwen-Image-2512', weightsGB: 30, encodersGB: 8, vaeGB: 0.7, note: '20B 级，需要 24GB 以上显存' },
  { id: 'flux2-klein-9b', name: 'FLUX.2 klein 9B（fp8）', weightsGB: 9, encodersGB: 4.7, vaeGB: 0.3, note: '16GB 级显存才舒服' },
  { id: 'flux1-dev', name: 'FLUX.1 dev（fp8）', weightsGB: 11.9, encodersGB: 4.7, vaeGB: 0.3, note: '8GB 卡只能用 GGUF Q4 且很慢' },
  { id: 'hidream-o1-int8', name: 'HiDream-O1 dev（int8）', weightsGB: 8, encodersGB: 4.5, vaeGB: 0.3, note: '15.9GB 原始权重的量化版' },
  { id: 'ideogram-4', name: 'Ideogram 4.0（int8）', weightsGB: 28, encodersGB: 5, vaeGB: 0.4, note: '拉丁文字排版强，但体积劝退 8GB 卡' },
  { id: 'sdxl', name: 'SDXL 1.0（fp16）', weightsGB: 6.9, encodersGB: 1.7, vaeGB: 0.3, note: '生态最全，8GB 可跑但偏紧' },
  { id: 'sd15', name: 'SD 1.5', weightsGB: 2.13, encodersGB: 0.25, vaeGB: 0.3, note: '老但轻，8GB 轻松' },
]

/** 扫已装模型：{ 子目录: [{name, gb}] }。 */
function scanInstalled(root) {
  const result = {}
  if (!root || !existsSync(root)) return result
  let subs = []
  try { subs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()) } catch { return result }
  for (const sub of subs) {
    const dir = join(root, sub.name)
    const files = []
    const walk = (d, depth) => {
      if (depth > 1) return
      let entries
      try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        const full = join(d, e.name)
        if (e.isDirectory()) { walk(full, depth + 1); continue }
        if (!/\.(safetensors|gguf|ckpt|sft)$/i.test(e.name)) continue
        try { files.push({ name: e.name, gb: Math.round((statSync(full).size / 1e9) * 100) / 100 }) } catch { /* 忽略 */ }
      }
    }
    walk(dir, 0)
    if (files.length) result[sub.name] = files
  }
  return result
}

/** 判定一个模型在这台机器上能不能跑。 */
export function judgeModel(model, vramGB) {
  // 实测结论只对同档显存成立，换机器就退回估算，避免拿别人的数据骗人
  if (model.measured && model.measuredOn && vramGB && Math.abs(vramGB - model.measuredOn) < 0.6) {
    return { verdict: model.measured, reason: model.note }
  }
  if (!vramGB) return { verdict: 'unknown', reason: '读不到显存，无法判定（可以手动传 vramGB）' }

  const resident = model.weightsGB + model.vaeGB + 1.2
  if (resident <= vramGB) return { verdict: 'ok', reason: '权重能整体驻留，速度正常' }
  if (resident <= vramGB * 1.5) return { verdict: 'marginal', reason: '要分阶段加载，速度掉到 2–5 倍慢' }
  return { verdict: 'no', reason: '远超显存，会退化成 PCIe 流式搬运（每张几十分钟）' }
}

export function probeHardware(opts = {}) {
  const comfy = opts.comfy || findComfyUI()
  const modelsRootInfo = opts.modelsRoot || findModelsRoot(comfy ? comfy.home : null)
  const vramGB = opts.vramGB !== undefined ? opts.vramGB : readVramGB()
  const gpuName = opts.gpuName || readGpuName()
  const totalGB = Math.round((totalmem() / 1073741824) * 10) / 10
  const freeGB = Math.round((freemem() / 1073741824) * 10) / 10
  const installed = opts.installed || scanInstalled(modelsRootInfo.root)

  const judged = MODEL_CATALOG.map((m) => ({ ...m, ...judgeModel(m, vramGB) }))
  const ok = judged.filter((m) => m.verdict === 'ok')
  const marginal = judged.filter((m) => m.verdict === 'marginal')
  const no = judged.filter((m) => m.verdict === 'no')

  const warnings = []
  if (freeGB < 8) warnings.push('可用内存只剩 ' + freeGB + 'GB：跑批量前先关掉 Docker / WSL / 大型 IDE，否则权重会走页面文件，整机被拖慢')
  if (vramGB && vramGB <= 8) warnings.push('显存 ' + vramGB + 'GB 属于入门级：只用 int8/GGUF 量化权重，不要建议全精度大模型')
  if (!vramGB) warnings.push('读不到显存：无法判断本地能不能跑，建议改走中转站或客户端额度')

  const installedNames = Object.values(installed).flat().map((f) => f.name)
  const hasHeavyZImage = installedNames.some((n) => /z_image_turbo_bf16/i.test(n))

  const best = ok.find((m) => m.id === 'z-image-turbo-int8') || ok[0] || null

  return {
    platform: PLATFORM,
    gpu: { name: gpuName, vramGB },
    memory: { totalGB, freeGB },
    models: { root: modelsRootInfo.root, rootSource: modelsRootInfo.source, exists: modelsRootInfo.exists, installed },
    verdict: {
      canRun: ok.map((m) => m.id),
      marginal: marginal.map((m) => m.id),
      cannotRun: no.map((m) => m.id),
      detail: judged.map((m) => ({ id: m.id, name: m.name, verdict: m.verdict, reason: m.reason })),
    },
    recommendation: {
      localWorthIt: ok.length > 0,
      bestLocalModel: best ? best.id : null,
      avoid: no.map((m) => m.name),
      note: ok.length === 0
        ? '这台机器没有能顺畅跑的开源生图模型，不要建议用户走本地，改走中转站或客户端额度'
        : '本地批量建议只用 ' + best.name + '；' + (no.slice(0, 3).map((m) => m.name).join(' / ') || '—') + ' 不要建议',
      extra: hasHeavyZImage && vramGB && vramGB <= 8 ? '本机装了 z_image_turbo_bf16（12.3GB）：8GB 卡上单张约 22 分钟，不要选它' : undefined,
    },
    warnings,
  }
}

const isMain = (() => {
  try { return process.argv[1] && import.meta.url === new URL('file://' + process.argv[1].replace(/\\/g, '/')).href }
  catch { return false }
})()

if (isMain) {
  const info = probeHardware()
  if (process.argv.includes('--brief')) {
    console.log('平台：' + info.platform + ' / ' + (info.gpu.name || '未知显卡') + ' / ' + (info.gpu.vramGB || '?') + 'GB VRAM / ' + info.memory.freeGB + 'GB 空闲内存')
    console.log('模型目录：' + (info.models.root || '未找到') + '（' + info.models.rootSource + '）')
    console.log(info.recommendation.note)
    for (const w of info.warnings) console.log('⚠ ' + w)
  } else {
    console.log(JSON.stringify(info, null, 2))
  }
}
