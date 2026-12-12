/**
 * 通道：CDP 驱动本机「千问办公」（QwenWorkCN）桌面端，跑多模态生成任务。
 *
 * 千问办公内置 `qwenwork_router`（服务端托管能力工具，走 media-generation 技能），
 * 支持文生图 / 图片编辑 / 多图参考 / 文生视频 / 图生视频 / 音乐。
 * 它的能力在云端 + 本地 agent 引擎里，没有对外 HTTP API，所以接入方式和豆包一样：
 * 附着调试口 → 注入提示词 → 点发送 → **从 agent 工作区收产物**。
 *
 * 产物落盘规则（实测）：
 *   %USERPROFILE%\.qwenworkcn\workspace\<YYYY-MM-DD>\<chatId>\outputs\<文件名>
 * 每次点「新任务」会换一个 chatId，所以用「发送前 / 发送后」的集合差集取新文件最可靠。
 *
 * 代价：App 必须带着 --remote-debugging-port 常驻。正常点开的千问办公没有调试口，
 * 本模块会先关掉再带参数拉起（窗口会闪一下）。设 relaunch=false 可禁用。
 */
import { existsSync, readdirSync, statSync, copyFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { execFileSync } from 'node:child_process'
import {findDesktopApp, PLATFORM, listProcesses } from './features/platform.mjs'

export const id = 'qianwen'
export const label = '千问办公（CDP）'

const DEFAULT_PORT = 19226

/** 安装根目录候选（跨平台，portable-ok：仅作兜底）；实际以「运行中进程 → 环境变量 → 这些路径」的顺序探测。 */
const ROOT_CANDIDATES = {
  win32: [
    process.env.QWENWORK_HOME,
    'F:\\软件\\QwenWorkCN',
    'C:\\Program Files\\QwenWorkCN',
    join(homedir(), 'AppData', 'Local', 'Programs', 'QwenWorkCN'),
  ],
  darwin: [process.env.QWENWORK_HOME, '/Applications/QwenWorkCN.app', join(homedir(), 'Applications', 'QwenWorkCN.app')],
  linux: [process.env.QWENWORK_HOME, join(homedir(), '.local', 'share', 'QwenWorkCN'), '/opt/QwenWorkCN'],
}
const DEFAULT_WORKSPACE = () => join(homedir(), '.qwenworkcn', 'workspace')

/** 每种产物认哪些扩展名。 */
const MEDIA_RE = {
  image: /\.(png|jpg|jpeg|webp)$/i,
  video: /\.(mp4|mov|webm|mkv)$/i,
  audio: /\.(mp3|wav|m4a|aac|ogg|flac)$/i,
}

const MANDATE = '\n\n请直接开始生成，不要向我提问、不要请求确认、不要只给方案。信息不足的地方请你自行合理设定最合适的参数。生成完成后用一行给出产物文件的路径。'

/** 画幅提示：千问办公不会从参数读尺寸，只能写进提示词。 */
const ASPECT_HINT = {
  '1:1': '画幅为正方形 1:1。',
  '2:3': '画幅为竖版 2:3。',
  '3:4': '画幅为竖版 3:4。',
  '3:2': '画幅为横版 3:2。',
  '4:3': '画幅为横版 4:3。',
  '16:9': '画幅为宽屏横版 16:9。',
  '9:16': '画幅为竖屏 9:16。',
}

const PREFIX = { image: '生成图片：', video: '生成视频：', audio: '生成音频：' }

async function probe(port) {
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/json/version', { signal: AbortSignal.timeout(2500) })
    return r.ok
  } catch { return false }
}

/**
 * 找可执行文件（跨平台）：
 *   config.exe → 运行中的进程 → 环境变量 QWENWORK_HOME → 常见安装根目录下的版本子目录。
 */
export function resolveExe(config = {}) {
  if (config.exe && existsSync(config.exe)) return config.exe

  const found = findDesktopApp(['QwenWorkCN', 'qwenwork', 'qwenworkhelper'])
  if (found && existsSync(found.exe)) return found.exe

  const roots = [...(ROOT_CANDIDATES[PLATFORM] || []), config.root].filter(Boolean)
  const exeNames = PLATFORM === 'win32' ? ['QwenWorkCN.exe'] : ['QwenWorkCN', 'qwenwork', 'QwenWorkCN.app/Contents/MacOS/QwenWorkCN']

  for (const root of roots) {
    // 布局一：<root>/<版本>/QwenWorkCN.exe
    try {
      const dirs = readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => ({ name: d.name, full: join(root, d.name, exeNames[0]) }))
        .filter((d) => existsSync(d.full))
        .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }))
      if (dirs.length > 0) return dirs[0].full
    } catch { /* 目录不存在 */ }
    // 布局二：<root>/QwenWorkCN.exe
    for (const name of exeNames) {
      const direct = join(root, name)
      if (existsSync(direct)) return direct
    }
  }

  throw new Error('找不到千问办公可执行文件（可设环境变量 QWENWORK_HOME / QWENWORK_EXE，或在 config.qianwen.exe 指定）')
}

/** 确保千问办公在监听调试口；返回 { port, launched }。 */
export async function ensureApp(config = {}, log = () => {}) {
  const port = Number(config.cdpPort || DEFAULT_PORT)
  if (await probe(port)) { log('千问办公已在监听调试口 ' + port); return { port, launched: false } }

  const exe = resolveExe(config)
  const mode = config.relaunch === undefined ? 'ask' : config.relaunch

  // auto 模式（非显式点名）绝不主动启动/重启客户端：
  // 拉起窗口、等调试口要几十秒，还会抢用户的鼠标焦点，等于替用户做决定。
  if (config.explicit !== true && mode !== true) {
    throw new Error('千问办公 没有在调试口上运行。启动或重启它会占窗口、要等几十秒，'
      + 'auto 模式不会替你启动；要用客户端出图请显式指定 channel=qianwen，'
      + '或在配置里把 relaunch 设为 true。')
  }
  if (mode === false) {
    throw new Error('千问办公没有调试口，且 relaunch=false —— 无法自动化。请用 --remote-debugging-port=' + port + ' 手动启动。')
  }
  if (mode === 'ask') {
    const running = listProcesses().some((p) => /QwenWorkCN|qwenwork/i.test(p.name))
    if (running) {
      throw new Error('千问办公正在运行但没有调试口。接管它需要先关掉再带调试口重启，会打断你当前正在用的窗口。'
        + '确认后请把配置里的 qianwen.relaunch 设为 true，或手动用 --remote-debugging-port=' + port + ' 启动它。')
    }
  }

  log('千问办公没有调试口，正在重启它…')
  try { execFileSync('taskkill', ['/F', '/IM', 'QwenWorkCN.exe'], { stdio: 'ignore' }) } catch { /* 没在跑 */ }
  await new Promise((r) => setTimeout(r, 3000))

  // 用 WMI 拉起，让千问办公脱离本进程的作业对象/进程树（直接 spawn 会被连带回收）。
  const ps = '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{'
    + "CommandLine='" + exe.replace(/'/g, "''") + " --remote-debugging-port=" + port + "'; "
    + "CurrentDirectory='" + exe.replace(/[\\/][^\\/]+$/, '').replace(/'/g, "''") + "'}; "
    + 'if ($r.ReturnValue -ne 0) { exit 1 }'
  try {
    execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore', timeout: 30000 })
  } catch (error) {
    throw new Error('拉起千问办公失败：' + String((error && error.message) || error))
  }

  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000))
    if (await probe(port)) { log('千问办公已带调试口启动'); return { port, launched: true } }
  }
  throw new Error('重启后 90 秒内调试口仍未就绪')
}

/** 一个极简 CDP 客户端（零依赖，用 Node 内置 WebSocket）。 */
export async function connect(port) {
  const list = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
  const page = list.find((t) => t.type === 'page')
  if (!page) throw new Error('千问办公里找不到主窗口 target')

  const wsc = new WebSocket(page.webSocketDebuggerUrl)
  let seq = 0
  const pending = new Map()
  wsc.addEventListener('message', (ev) => {
    let m
    try { m = JSON.parse(ev.data) } catch { return }
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id); pending.delete(m.id)
      m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result)
    }
  })
  await new Promise((res, rej) => {
    wsc.addEventListener('open', res, { once: true })
    wsc.addEventListener('error', () => rej(new Error('CDP WebSocket 连接失败')), { once: true })
  })
  const send = (method, params = {}) => new Promise((res, rej) => {
    const i = ++seq; pending.set(i, { res, rej })
    wsc.send(JSON.stringify({ id: i, method, params }))
  })
  await send('Runtime.enable')
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error('页面执行异常：' + JSON.stringify(r.exceptionDetails).slice(0, 300))
    return r.result.value
  }
  return { evaluate, close: () => wsc.close(), page }
}

/** 列出工作区里指定类型的产物（只看 outputs 目录，避免把 uploads 里的输入图当结果）。 */
function listArtifacts(root, kind) {
  const out = new Map()
  const re = MEDIA_RE[kind]
  if (!re || !existsSync(root)) return out
  const stack = [{ dir: root, depth: 0 }]
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()
    if (depth > 5) continue
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) { stack.push({ dir: full, depth: depth + 1 }); continue }
      if (!re.test(entry.name)) continue
      if (!/[\\/]outputs[\\/]/.test(full)) continue
      try { out.set(full, statSync(full).mtimeMs) } catch { /* 忽略 */ }
    }
  }
  return out
}

/** 按字节判断图片真实类型（防止服务端把 JPEG 写成 .png）。 */
function sniffExt(bytes, fallback) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg'
  if (bytes.length >= 8 && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'png'
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF') return 'webp'
  return fallback
}

/** 把提示词送进千问办公并等产物落盘。kind: 'image' | 'video' | 'audio' */
export async function runTask({ prompt, kind = 'image', size, dir, config = {}, log = () => {}, join: joinFn }) {
  const re = MEDIA_RE[kind]
  if (!re) throw new Error('未知产物类型：' + kind)

  const workspace = config.workspaceRoot || DEFAULT_WORKSPACE()
  const { port, launched } = await ensureApp(config, log)
  if (launched) await new Promise((r) => setTimeout(r, 6000))

  const before = listArtifacts(workspace, kind)
  log('发送前工作区已有 ' + before.size + ' 个 ' + kind + ' 文件')

  const cdp = await connect(port)
  try {
    // 每次生成前开一个新任务：否则上一轮的对话上下文和输入残留会串进来。
    const newTask = await cdp.evaluate(
      "(() => { const b = document.querySelector('button[aria-label=\"新任务\"]'); if (!b) return 'no-btn'; b.click(); return 'clicked'; })()",
    )
    if (newTask !== 'clicked') throw new Error('千问办公找不到「新任务」按钮（App 改版了？）')
    await new Promise((r) => setTimeout(r, 2500))

    const aspect = kind === 'image' && typeof size === 'string'
      ? (ASPECT_HINT[size.trim()] || (/^\d{3,4}x\d{3,4}$/.test(size.trim()) ? '画幅为 ' + size.trim() + '。' : ''))
      : ''
    const text = PREFIX[kind] + prompt + aspect + MANDATE

    const typed = await cdp.evaluate(
      "(() => { const ed = document.querySelector('[contenteditable=\"true\"]') || document.querySelector('textarea[placeholder]'); if (!ed) return 'no-editor';"
      + " ed.focus(); document.execCommand('selectAll', false, null); document.execCommand('delete', false, null);"
      + " document.execCommand('insertText', false, " + JSON.stringify(text) + ");"
      + " return (ed.innerText || '').trim(); })()",
    )
    if (typed === 'no-editor') throw new Error('千问办公页面里找不到输入框（App 改版了？）')
    log('提示词已注入输入框')

    await new Promise((r) => setTimeout(r, 1200))
    const clicked = await cdp.evaluate(
      "(() => { const b = document.querySelector('button[aria-label=\"发送消息\"]'); if (!b) return 'no-btn'; if (b.disabled) return 'disabled'; b.click(); return 'clicked'; })()",
    )
    log('发送：' + clicked)
    if (clicked !== 'clicked') throw new Error('千问办公发送按钮不可用：' + clicked)

    const perKind = { image: 420, video: 900, audio: 600 }
    const timeoutSec = Number(config[kind + 'TimeoutSec'] || config.timeoutSec) || perKind[kind]
    const deadline = Date.now() + timeoutSec * 1000
    let waited = 0
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 6000))
      waited += 6
      const now = listArtifacts(workspace, kind)
      const fresh = [...now.keys()].filter((k) => !before.has(k))
      if (fresh.length > 0) {
        // 文件可能还在写：等它稳定下来再拷。
        await new Promise((r) => setTimeout(r, 1500))
        fresh.sort((a, b) => (now.get(b) || 0) - (now.get(a) || 0))
        const files = []
        for (const src of fresh.slice(0, 4)) {
          const bytes = readFileSync(src)
          const rawExt = (src.split('.').pop() || 'png').toLowerCase()
          const ext = kind === 'image' ? sniffExt(bytes, rawExt) : rawExt
          const dst = joinFn(dir, 'qianwen-' + kind + '-' + Date.now() + '-' + files.length + '.' + ext)
          copyFileSync(src, dst)
          files.push({ path: dst, bytes: statSync(dst).size, format: ext, source: src })
        }
        return { files, meta: { cdpPort: port, workspace, relaunched: launched, kind, waitedSec: waited } }
      }
      if (waited % 30 === 0) log('等待 ' + kind + ' 产物中… ' + waited + 's')
    }

    // 超时：把 agent 最后说的话抓出来（多半是反问或报错），否则用户只看到"超时"。
    let tail = ''
    try { tail = await cdp.evaluate("(document.body.innerText || '').slice(-800)") } catch { /* 抓不到就算了 */ }
    const lines = String(tail).split('\n').map((s) => s.trim()).filter(Boolean)
    const asked = lines.filter((l) => /[？?]$/.test(l)).slice(-3)
    const hint = asked.length
      ? '千问办公似乎反问了你：' + asked.join(' / ')
      : '千问办公最后的输出：' + lines.slice(-5).join(' / ').slice(0, 400)
    throw new Error('等待 ' + timeoutSec + ' 秒没有新的 ' + kind + ' 产物。' + hint)
  } finally {
    cdp.close()
  }
}

/** 兼容旧调用：生图。 */
export async function generate(args) {
  return runTask({ ...args, kind: 'image' })
}
