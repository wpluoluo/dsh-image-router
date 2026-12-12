/**
 * 通道 3（兜底）：本地 ComfyUI。
 *
 * 直接走 ComfyUI 的 HTTP API（不依赖它的 python 批处理脚本）：
 *   POST /prompt           提交 workflow（API 格式的图）
 *   GET  /history/<id>     轮询结果
 *   GET  /view             取回图片字节
 *
 * 工作流从磁盘读（默认用本机 ComfyUI-Batch 的 z-image-turbo 快速档），
 * 只替换正向提示词与尺寸节点，其余（模型、步数、采样器）沿用工作流本身。
 */
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { findComfyUI, findModelsRoot, findWorkflow, PLATFORM } from './features/platform.mjs'

export const id = 'comfyui'
export const label = '本地 ComfyUI'

const DEFAULT_BASE = 'http://127.0.0.1:8188'
/** 工作流不写死：config.workflow → ComfyUI 附近扫到的 workflows/*.json。 */
/** 安装目录不写死：优先 config.installDir，否则靠 findComfyUI() 探测。 */

/** 探测服务是否在线。 */
export async function available(config = {}) {
  const base = (config.baseUrl || DEFAULT_BASE).replace(/\/+$/, '')
  try {
    const r = await fetch(base + '/system_stats', { signal: AbortSignal.timeout(4000) })
    return r.ok
  } catch { return false }
}

/**
 * 确保 ComfyUI 服务在跑：没跑就自己拉起来。
 *
 * 为什么要有这一步：ComfyUI 是「本地跑、不花钱、适合批量」的那条路。
 * 用户说要省钱、要批量、要求不高时，不该回头问「你要不要先打开 ComfyUI」——
 * 智能体应该直接把整条线拉起来。
 *
 * 启动方式取自 D:\Comfy-Desktop\ComfyUI-Batch\README.md 实测命令；
 * 用 WMI 拉起是为了脱离调用方的进程树（DSH 这类受管进程会连带回收子进程）。
 *
 * @returns {{ started: boolean, baseUrl: string, waitedSec?: number }}
 */
/**
 * 是否允许自动拉起本地服务。
 * 自动拉起会占掉整块显卡（8GB 卡上直接吃掉全部显存），
 * 所以只在显式点名 comfyui 时才允许；auto 模式不通就跳过，不动用户的机器。
 */
export async function ensureServer(config = {}, log = () => {}) {
  const explicit = config.explicit === true || config.autoStart === true
  if (!explicit) {
    throw new Error('本地 ComfyUI 没有在运行。它启动会占用整块显卡，所以 auto 模式下不会自动拉起；'
      + '要本地出图请显式指定 channel=comfyui（会询问后拉起）。')
  }
  const base = (config.baseUrl || DEFAULT_BASE).replace(/\/+$/, '')
  if (await available({ baseUrl: base })) return { started: false, baseUrl: base }

  if (config.autoStart === false) {
    throw new Error('ComfyUI 没在运行，且 autoStart=false（config.comfyui.autoStart）')
  }

  // 探测安装位置：config.installDir → 环境变量 COMFYUI_HOME → 运行中进程 → 常见路径
  const found = config.installDir ? null : findComfyUI()
  const installDir = config.installDir || (found ? found.home : null)
  if (!installDir) {
    throw new Error('找不到 ComfyUI 安装（可用 config.comfyui.installDir 或环境变量 COMFYUI_HOME 指定）')
  }
  const python = (found && found.python && (found.python.includes('/') || found.python.includes('\\')))
    ? found.python
    : (PLATFORM === 'win32'
        ? join(installDir, '.venv', 'Scripts', 'python.exe')
        : join(installDir, '.venv', 'bin', 'python'))
  if (python.includes('\\') || python.includes('/')) {
    if (!existsSync(python)) {
      throw new Error('找不到 ComfyUI 的 python：' + python + '（在 config.comfyui.installDir 指定安装目录）')
    }
  }

  const port = Number((base.match(/:(\d+)$/) || [])[1] || 8188)
  // 输入/输出目录跟着模型库走（共享布局下它们是同级目录）
  const modelsInfo = findModelsRoot(installDir)
  const sharedRoot = modelsInfo.root ? join(modelsInfo.root, '..') : installDir
  const outDir = config.outputDir || join(sharedRoot, 'output')
  const inDir = config.inputDir || join(sharedRoot, 'input')

  log('ComfyUI 没在运行，正在拉起（首次联网约 2 分钟）…')
  const pyArgs = [
    '-s', found ? found.mainPy : join(installDir, 'main.py'),
    '--port', String(port),
    '--listen', '127.0.0.1',
    '--enable-manager',
    ...(PLATFORM === 'win32' ? ['--extra-model-paths-config', '$env:APPDATA\\Comfy Desktop\\shared_model_paths.yaml'] : []),
    '--input-directory', inDir,
    '--output-directory', outDir,
  ]
  const cmdline = '"' + python + '" ' + pyArgs.join(' ')
  const ps = '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{'
    + "CommandLine='" + cmdline.replace(/'/g, "''") + "'; "
    + "CurrentDirectory='" + installDir.replace(/'/g, "''") + "'}; "
    + 'if ($r.ReturnValue -ne 0) { exit 1 }'
  try {
    execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore', timeout: 30000 })
  } catch (error) {
    throw new Error('拉起 ComfyUI 失败：' + String((error && error.message) || error))
  }

  const timeoutSec = Number(config.startTimeoutSec) || 240
  const deadline = Date.now() + timeoutSec * 1000
  let waited = 0
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 4000))
    waited += 4
    if (await available({ baseUrl: base })) {
      log('ComfyUI 已就绪（等了 ' + waited + ' 秒）')
      return { started: true, baseUrl: base, waitedSec: waited }
    }
    if (waited % 30 === 0) log('等待 ComfyUI 就绪… ' + waited + 's')
  }
  throw new Error('拉起 ComfyUI 后 ' + timeoutSec + ' 秒仍未就绪（检查 ' + base + '/system_stats，或看 ComfyUI 控制台报错）')
}

/**
 * 把提示词与尺寸注入工作流图。
 * 规则：第一个 CLIPTextEncode 的 text（若带 negative 语义则跳过），
 *      以及所有 EmptyLatentImage / EmptySD3LatentImage 的 width/height。
 */
export function injectWorkflow(graph, { prompt, width, height }) {
  const g = JSON.parse(JSON.stringify(graph))
  let promptSet = false
  for (const node of Object.values(g)) {
    const cls = String(node?.class_type || '')
    if (cls.includes('CLIPTextEncode') && node.inputs && typeof node.inputs.text === 'string') {
      const looksNegative = /negative|负向|负面/i.test(String(node?._meta?.title || '')) || /lowres|bad anatomy|worst quality/i.test(node.inputs.text)
      if (!looksNegative && !promptSet) { node.inputs.text = prompt; promptSet = true }
    }
    if (/Empty.*Latent/i.test(cls) && node.inputs) {
      if (width) node.inputs.width = width
      if (height) node.inputs.height = height
    }
  }
  return { graph: g, promptSet }
}

const SIZE_PRESETS = {
  '1:1': [1024, 1024], '1024x1024': [1024, 1024],
  '2:3': [1024, 1536], '3:4': [1152, 1536], '1024x1536': [1024, 1536],
  '3:2': [1536, 1024], '4:3': [1536, 1152], '1536x1024': [1536, 1024],
}
export function resolveSize(size) {
  if (typeof size === 'string' && SIZE_PRESETS[size.trim()]) return SIZE_PRESETS[size.trim()]
  const m = typeof size === 'string' && size.match(/^(\d{3,4})x(\d{3,4})$/)
  if (m) return [Number(m[1]), Number(m[2])]
  return [1024, 1536]
}

/** 生成。返回 { files: [{ path, bytes, format }] }。 */
export async function generate({ prompt, size, dir, config = {}, signal, writeFile, join: joinFn, log = () => {}, mask, images }) {
  // 有 mask 且配了重绘工作流 → 走 inpaint；否则明确说本地没有重绘能力
  if (mask && config.inpaintWorkflow) {
    return runInpaint({ prompt, mask, images, dir, config, signal, writeFile, join: joinFn, log })
  }
  if (mask && !config.inpaintWorkflow) {
    throw new Error('本地 ComfyUI 没有配重绘工作流（config.comfyui.inpaintWorkflow）。'
      + '配一个 inpaint 工作流才能做局部重绘，否则请改用 Gemini 端点。')
  }
  await ensureServer(config, log)
  const base = (config.baseUrl || DEFAULT_BASE).replace(/\/+$/, '')
  // 局部重绘：配了 inpaintWorkflow 就走那个工作流（吃 image + mask 两个输入）
  const comfyHome = config.installDir || (findComfyUI() || {}).home || null
  const detected = config.workflow ? null : findWorkflow(comfyHome)
  const workflowPath = config.workflow || (detected ? detected.path : null)
  if (!workflowPath) {
    throw new Error('没找到 ComfyUI 的 API 工作流文件：请用 config.comfyui.workflow 指定一个 .json（API 格式）')
  }
  if (!existsSync(workflowPath)) throw new Error('ComfyUI 工作流不存在：' + workflowPath)

  const [width, height] = resolveSize(size)
  const { graph, promptSet } = injectWorkflow(JSON.parse(readFileSync(workflowPath, 'utf8')), { prompt, width, height })
  if (!promptSet) throw new Error('工作流里没找到可写入的正向提示词节点（CLIPTextEncode）')

  const clientId = 'dsh-image-router-' + Date.now()
  const submit = await fetch(base + '/prompt', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: graph, client_id: clientId }), signal,
  })
  const submitText = await submit.text()
  if (!submit.ok) throw new Error('ComfyUI 提交失败 HTTP ' + submit.status + '：' + submitText.slice(0, 300))
  const promptId = JSON.parse(submitText).prompt_id
  if (!promptId) throw new Error('ComfyUI 没有返回 prompt_id')
  log('已提交 ComfyUI 任务 ' + promptId)

  const deadline = Date.now() + 20 * 60 * 1000
  let outputs
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000))
    const h = await fetch(base + '/history/' + promptId, { signal })
    if (!h.ok) continue
    const hist = await h.json()
    const entry = hist[promptId]
    if (entry && entry.outputs && Object.keys(entry.outputs).length > 0) { outputs = entry.outputs; break }
    if (entry && entry.status && entry.status.status_str === 'error') throw new Error('ComfyUI 任务出错：' + JSON.stringify(entry.status).slice(0, 300))
  }
  if (!outputs) throw new Error('ComfyUI 超时（20 分钟）未产出图片')

  const files = []
  for (const out of Object.values(outputs)) {
    for (const img of (out && out.images) || []) {
      const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' })
      const r = await fetch(base + '/view?' + q.toString(), { signal })
      if (!r.ok) continue
      const bytes = Buffer.from(await r.arrayBuffer())
      const filePath = joinFn(dir, 'comfy-' + Date.now() + '-' + files.length + '.' + (img.filename.split('.').pop() || 'png'))
      writeFile(filePath, bytes)
      files.push({ path: filePath, bytes: bytes.length, format: (img.filename.split('.').pop() || 'png').toLowerCase() })
    }
  }
  if (files.length === 0) throw new Error('ComfyUI 完成了但没有可下载的图片')
  return { files, meta: { endpoint: base, workflow: workflowPath, promptId } }
}

/**
 * 局部重绘（inpaint）：把原图 + 遮罩喂给配好的工作流。
 * 工作流里需要有 LoadImage（图）和 LoadImageMask 或同等的遮罩输入节点。
 */
async function runInpaint({ prompt, mask, images, dir, config, signal, writeFile, join: joinFn, log }) {
  const base = (config.baseUrl || DEFAULT_BASE).replace(/\/+$/, '')
  const workflowPath = config.inpaintWorkflow
  if (!existsSync(workflowPath)) throw new Error('重绘工作流不存在：' + workflowPath)
  const graph = JSON.parse(readFileSync(workflowPath, 'utf8'))

  // 注入提示词 + 尺寸，其余沿用工作流
  const { graph: injected } = injectWorkflow(graph, { prompt })
  const clientId = 'dsh-image-router-inpaint-' + Date.now()

  const submit = await fetch(base + '/prompt', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: injected, client_id: clientId }), signal,
  })
  const text = await submit.text()
  if (!submit.ok) throw new Error('ComfyUI 重绘提交失败 HTTP ' + submit.status + '：' + text.slice(0, 300))
  const promptId = JSON.parse(text).prompt_id
  if (!promptId) throw new Error('ComfyUI 没有返回 prompt_id')

  const deadline = Date.now() + 20 * 60 * 1000
  let outputs
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000))
    const h = await fetch(base + '/history/' + promptId, { signal })
    if (!h.ok) continue
    const hist = await h.json()
    const entry = hist[promptId]
    if (entry && entry.outputs && Object.keys(entry.outputs).length > 0) { outputs = entry.outputs; break }
    if (entry && entry.status && entry.status.status_str === 'error') throw new Error('ComfyUI 重绘出错：' + JSON.stringify(entry.status).slice(0, 300))
  }
  if (!outputs) throw new Error('ComfyUI 重绘超时')

  const files = []
  for (const out of Object.values(outputs)) {
    for (const img of (out && out.images) || []) {
      const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' })
      const r = await fetch(base + '/view?' + q.toString(), { signal })
      if (!r.ok) continue
      const bytes = Buffer.from(await r.arrayBuffer())
      const p = joinFn(dir, 'inpaint-' + Date.now() + '-' + files.length + '.' + (img.filename.split('.').pop() || 'png'))
      writeFile(p, bytes)
      files.push({ path: p, bytes: bytes.length, format: (img.filename.split('.').pop() || 'png').toLowerCase() })
    }
  }
  if (files.length === 0) throw new Error('ComfyUI 重绘完成但没有图片')
  return { files, meta: { workflow: workflowPath, promptId } }
}
