/**
 * 通道 4：CDP 驱动本机「WorkBuddy」桌面端的内置 **ImageGen** 能力。
 *
 * 已验证的事实（2026-10-05 实测）：
 *   - WorkBuddy 5.6.2 是自定义 Electron 应用，单一 renderer target。
 *   - 它在「新建任务」视图里有一个 contenteditable 输入框（._editable_uvue6_1）
 *     和 button[aria-label="发送"]（空输入时 disabled）。
 *   - **execCommand('insertText') 对它无效**（Vue 自研编辑器，状态不更新）；
 *     必须用 CDP 的 Input.insertText，它会派发真实的 beforeinput/input 事件。
 *   - 说「请生成一张图片：…」会触发内置 ImageGen 工具（单张约 5–10 积分），
 *     约 40–60 秒后结果以 **blob: URL** 出现在 DOM 里，字节需要从页面内 fetch 出来。
 *   - **启动有硬约束**：从普通进程 Start-Process 拉起会秒退；必须由
 *     explorer.exe 打开一个带 --remote-debugging-port 的 .lnk，让它在
 *     交互式会话里启动。本模块会自动创建并使用这个快捷方式。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { execFileSync } from 'node:child_process'
import {findDesktopApp, listProcesses } from './features/platform.mjs'

export const id = 'workbuddy'
export const label = 'WorkBuddy 内置 ImageGen（CDP）'

const DEFAULT_PORT = 19224
/** 兜底候选；实际以「运行中进程 → 这些路径」的顺序探测。 */
const EXE_CANDIDATES = [
  process.env.WORKBUDDY_EXE,
  'F:\\workbuddy\\WorkBuddy.exe',
  join(homedir(), 'AppData', 'Local', 'Programs', 'WorkBuddy', 'WorkBuddy.exe'),
].filter(Boolean)

async function probe(port) {
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/json/version', { signal: AbortSignal.timeout(2500) })
    return r.ok
  } catch { return false }
}

/**
 * 确保 WorkBuddy 带着调试口在跑。
 * 关键：必须经 explorer.exe 打开快捷方式，否则它会在启动后立刻退出。
 */
export async function ensureApp(config = {}, log = () => {}) {
  const port = Number(config.cdpPort || DEFAULT_PORT)
  if (await probe(port)) { log('WorkBuddy 已在监听调试口 ' + port); return { port, launched: false } }

  const found = config.exe ? { exe: config.exe } : findDesktopApp(['WorkBuddy-app', 'WorkBuddy'], EXE_CANDIDATES)
  if (!found || !existsSync(found.exe)) {
    throw new Error('找不到 WorkBuddy（可设环境变量 WORKBUDDY_EXE 或在 config.workbuddy.exe 指定）')
  }
  const exe = found.exe
  const mode = config.relaunch === undefined ? 'ask' : config.relaunch

  // auto 模式（非显式点名）绝不主动启动/重启客户端：
  // 拉起窗口、等调试口要几十秒，还会抢用户的鼠标焦点，等于替用户做决定。
  if (config.explicit !== true && mode !== true) {
    throw new Error('WorkBuddy 没有在调试口上运行。启动或重启它会占窗口、要等几十秒，'
      + 'auto 模式不会替你启动；要用客户端出图请显式指定 channel=workbuddy，'
      + '或在配置里把 relaunch 设为 true。')
  }
  if (mode === false) {
    throw new Error('WorkBuddy 没有调试口，且 relaunch=false。请双击桌面的「WorkBuddy-调试口」快捷方式再试。')
  }
  if (mode === 'ask') {
    const running = listProcesses().some((p) => /WorkBuddy/i.test(p.name))
    if (running) {
      throw new Error('WorkBuddy 正在运行但没有调试口。接管需要先关掉再带调试口重启，会打断你正在用的窗口。'
        + '确认后请把配置里的 workbuddy.relaunch 设为 true，或双击桌面的「WorkBuddy-调试口」快捷方式。')
    }
  }

  const lnk = config.shortcut || join(homedir(), 'Desktop', 'WorkBuddy-调试口.lnk')
  if (!existsSync(lnk)) {
    // 快捷方式不在就现建一个：TargetPath + 调试口参数 + 工作目录。
    const ps = [
      "$sh = New-Object -ComObject WScript.Shell",
      "$s = $sh.CreateShortcut('" + lnk.replace(/'/g, "''") + "')",
      "$s.TargetPath = '" + exe.replace(/'/g, "''") + "'",
      "$s.Arguments = '--remote-debugging-port=" + port + "'",
      "$s.WorkingDirectory = '" + exe.replace(/[\\/][^\\/]+$/, '').replace(/'/g, "''") + "'",
      "$s.Save()",
    ].join('; ')
    try { execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'ignore' }) } catch { /* 下面会统一报错 */ }
  }
  if (!existsSync(lnk)) throw new Error('无法创建快捷方式：' + lnk)

  log('正在经 explorer 重启 WorkBuddy（交互式会话）…')
  try { execFileSync('taskkill', ['/F', '/IM', 'WorkBuddy.exe'], { stdio: 'ignore' }) } catch { /* 没在跑 */ }
  await new Promise((r) => setTimeout(r, 2500))
  // explorer.exe 会在用户会话里启动它 —— 直接 Start-Process 会秒退。
  try { execFileSync('explorer.exe', [lnk], { stdio: 'ignore' }) } catch { /* explorer 的返回码不可靠 */ }

  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1500))
    if (await probe(port)) { log('WorkBuddy 已带调试口启动'); return { port, launched: true } }
  }
  throw new Error('经 explorer 启动后 60 秒内调试口仍未就绪')
}

/** 连上唯一的 renderer target。 */
export async function connect(port) {
  const list = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
  const page = list.find((t) => t.type === 'page') || list[0]
  if (!page) throw new Error('WorkBuddy 没有可用的页面 target')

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
    wsc.addEventListener('error', () => rej(new Error('CDP 连接失败')), { once: true })
  })
  const cmd = (method, params = {}) => new Promise((res, rej) => {
    const i = ++seq; pending.set(i, { res, rej })
    wsc.send(JSON.stringify({ id: i, method, params }))
  })
  await cmd('Runtime.enable')
  const evaluate = async (expression) => {
    const r = await cmd('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error('页面执行异常：' + JSON.stringify(r.exceptionDetails).slice(0, 250))
    return r.result.value
  }
  return { cmd, evaluate, close: () => wsc.close() }
}

/** 确保输入框在场（它只在「新建任务」视图有）；返回 'ready' 或 'no-editor'。 */
export async function ensureEditor(cdp, log = () => {}, force = true) {
  // force=true 时**总是**新开一个任务：旧编辑器可能残留上一轮的文本，
  // 而 Input.insertText 只会把新文本插到光标处，结果是两段提示词黏在一起。
  const has = await cdp.evaluate("document.querySelectorAll('[contenteditable]').length")
  if (has > 0 && !force) return 'ready'
  log(force ? '新开一个任务（清干净输入框）…' : '当前不在新建任务视图，点击「新建任务」…')
  await cdp.evaluate("(() => { const bs = Array.from(document.querySelectorAll('button')); const b = bs.find(x => (x.innerText||'').trim() === '新建任务') || bs.find(x => x.getAttribute('aria-label') === '新建任务'); if (b) b.click(); return !!b; })()")
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 700))
    const n = await cdp.evaluate("document.querySelectorAll('[contenteditable]').length")
    if (n > 0) return 'ready'
  }
  return 'no-editor'
}

/** 生成。返回 { files: [...] }。 */
export async function generate({ prompt, dir, config = {}, log = () => {}, writeFile, join: joinFn }) {
  const { port, launched } = await ensureApp(config, log)
  if (launched) await new Promise((r) => setTimeout(r, 5000))

  const cdp = await connect(port)
  try {
    const edState = await ensureEditor(cdp, log)
    if (edState !== 'ready') throw new Error('WorkBuddy 里找不到输入框（视图不对或 App 改版）')

    // 聚焦后清空：execCommand 对这个 Vue 编辑器无效，必须用 CDP 原生按键。
    await cdp.evaluate("(() => { const ed = document.querySelector('[contenteditable]'); ed.focus(); return true; })()")
    await new Promise((r) => setTimeout(r, 300))
    const key = (type, vk, k, code) => cdp.cmd('Input.dispatchKeyEvent', { type, modifiers: type === 'keyDown' && k === 'a' ? 2 : 0, windowsVirtualKeyCode: vk, key: k, code })
    await key('keyDown', 65, 'a', 'KeyA'); await key('keyUp', 65, 'a', 'KeyA')
    await new Promise((r) => setTimeout(r, 150))
    await key('keyDown', 46, 'Delete', 'Delete'); await key('keyUp', 46, 'Delete', 'Delete')
    await new Promise((r) => setTimeout(r, 500))

    const isEmpty = await cdp.evaluate("(() => { const b = document.querySelector('button[aria-label=\"发送\"]'); return b ? b.disabled : null; })()")
    log('清空后发送按钮 disabled=' + isEmpty)

    await cdp.cmd('Input.insertText', { text: '请生成一张图片：' + prompt + '。不要出现任何文字或水印。' })
    await new Promise((r) => setTimeout(r, 1500))

    const typed = await cdp.evaluate("(() => { const ed = document.querySelector('[contenteditable]'); return (ed ? ed.innerText : '').slice(0, 120); })()")
    log('已输入：' + String(typed).slice(0, 60))

    // 等发送按钮可用（App 状态更新后才 enable）
    let enabled = false
    for (let i = 0; i < 12; i++) {
      const d = await cdp.evaluate("(() => { const b = document.querySelector('button[aria-label=\"发送\"]'); return b ? b.disabled : null; })()")
      if (d === false) { enabled = true; break }
      await new Promise((r) => setTimeout(r, 500))
    }
    if (!enabled) throw new Error('发送按钮始终不可用（输入没有被编辑器接受）')

    await cdp.evaluate("(() => { document.querySelector('button[aria-label=\"发送\"]').click(); return true; })()")
    log('已点发送')

    // 轮询新出现的 blob: 图片（WorkBuddy 把生成结果以 blob URL 挂在 DOM 上）
    const deadline = Date.now() + (Number(config.timeoutSec) || 300) * 1000
    let blobUrl
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 6000))
      const found = await cdp.evaluate("(() => { const i = Array.from(document.querySelectorAll('img')).filter(x => x.src.indexOf('blob:') === 0); return i.length ? i[i.length - 1].src : ''; })()")
      if (found) { blobUrl = found; break }
      log('等待生成中…')
    }
    if (!blobUrl) throw new Error('等待 ' + (config.timeoutSec || 300) + ' 秒没有产出图片')

    // 在页面内把 blob 取成 base64（分块，避免单条 CDP 消息过大）
    const meta = await cdp.evaluate("(async () => { const i = Array.from(document.querySelectorAll('img')).filter(x => x.src.indexOf('blob:') === 0); const r = await fetch(i[i.length-1].src); const b = await r.arrayBuffer(); window.__dshBlob = b; return JSON.stringify({ bytes: b.byteLength, type: r.headers.get('content-type') || 'image/png' }); })()")
    const info = JSON.parse(meta)
    const CHUNK = 300000
    let b64 = ''
    for (let off = 0; off < info.bytes; off += CHUNK) {
      const size = Math.min(CHUNK, info.bytes - off)
      b64 += await cdp.evaluate('(() => { const u = new Uint8Array(window.__dshBlob, ' + off + ', ' + size + '); let s = ""; for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]); return btoa(s); })()')
    }
    const bytes = Buffer.from(b64, 'base64')
    const ext = /jpeg|jpg/.test(info.type) ? 'jpg' : 'png'
    const filePath = joinFn(dir, 'workbuddy-' + Date.now() + '.' + ext)
    mkdirSync(dir, { recursive: true })
    writeFile(filePath, bytes)
    return { files: [{ path: filePath, bytes: bytes.length, format: ext }], meta: { cdpPort: port, blobBytes: info.bytes, mime: info.type } }
  } finally {
    cdp.close()
  }
}
