/**
 * 通道：CDP 驱动本机「豆包工作」桌面端，跑多模态生成任务 —— 零 API key，走豆包自己的额度。
 *
 * 支持三种产物（豆包是三者里唯一音频/视频/图片全能的）：
 *   image  内置 ImageGen（已验证，2048×2048）
 *   video  text_to_video / image_to_video（Seedance 2.5，最长 30s）
 *   audio  text_to_audio_plus（人声配音 / 音乐 / 音效 / 环境声）
 *
 * 与其它通道的根本差别：这不是 HTTP API，而是**驱动一个正在运行的桌面 App**。
 * 豆包的生成能力在云端 agent 里（它自己会跑代码去取签名 URL 并落盘），
 * 所以唯一接入方式就是 CDP：附着调试口 → 注入提示词 → 点发送 → **从磁盘收产物**。
 *
 * 代价：App 必须带着 --remote-debugging-port 常驻。正常点开的豆包没有调试口
 * （单实例锁，附不上），所以要由本模块先关掉再带参数拉起 —— 这会让豆包窗口闪一下。
 * 设 relaunch=false 可禁用这个破坏性动作（此时若 App 没带调试口就明确报错）。
 */
import { existsSync, readdirSync, statSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { execFileSync, spawn } from 'node:child_process'
import {findDesktopApp, listProcesses } from './features/platform.mjs'

export const id = 'doubao'
export const label = '豆包工作桌面端（CDP）'

/** 兜底候选；实际以「运行中进程 → 这些路径」的顺序探测。 */
const EXE_CANDIDATES = [
  process.env.DOUBAO_EXE,
  'F:\\DoubaoWork\\app\\DoubaoWork.exe',
  'C:\\Program Files\\Doubao\\Doubao.exe',
  join(homedir(), 'AppData', 'Local', 'Doubao', 'Doubao.exe'),
].filter(Boolean)
const DEFAULT_PORT = 19222

/**
 * 每种产物的扩展名、提示词前缀、以及**必须附上的硬指令**。
 *
 * 豆包靠提示词里的意图词选工具（"生成图片：" / "生成视频：" / "生成音频："）。
 *
 * MANDATE 是踩坑后加的：豆包在信息不足时会**反问确认**而不是直接生成，
 * 那样调用就白等了。所以每次都明确要求"不要反问、缺的参数自行合理设定、
 * 直接开始生成" —— 这是让自动化可靠的前提。
 */
const MANDATE = '\n\n请直接开始生成，不要向我提问、不要请求确认、不要只给方案。信息不足的地方请你自行合理设定最合适的参数。生成完成后用一行给出产物文件的绝对路径。'

/**
 * 画幅提示。豆包不会从参数里读 size，只能写进提示词 ——
 * 漏了这步它就会自选比例（实测传 1:1 却出了 16:9 横版）。
 */
const ASPECT_HINT = {
  '1:1': '画幅为正方形 1:1。',
  '2:3': '画幅为竖版 2:3。',
  '3:4': '画幅为竖版 3:4。',
  '3:2': '画幅为横版 3:2。',
  '4:3': '画幅为横版 4:3。',
  '16:9': '画幅为宽屏横版 16:9。',
  '9:16': '画幅为竖屏 9:16。',
}

const KINDS = {
  image: { re: /\.(png|jpg|jpeg|webp)$/i, prefix: '生成图片：', hint: '', ext: 'png' },
  video: { re: /\.(mp4|mov|webm|mkv)$/i, prefix: '生成视频：', hint: '。时长 5 秒，横版 16:9。', ext: 'mp4' },
  audio: { re: /\.(mp3|wav|m4a|aac|ogg|flac)$/i, prefix: '生成音频：', hint: '。时长 10 秒左右。', ext: 'mp3' },
}

async function probe(port) {
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/json/version', { signal: AbortSignal.timeout(2500) })
    return r.ok
  } catch { return false }
}

/** 列出目标目录下指定类型的产物（递归两层：<日期>/<会话>/）。 */
function listArtifacts(root, kind, depth = 0) {
  const out = new Map()
  const re = KINDS[kind].re
  if (!existsSync(root)) return out
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name)
    if (entry.isDirectory()) {
      if (depth < 3) for (const [k, v] of listArtifacts(full, kind, depth + 1)) out.set(k, v)
      continue
    }
    if (!re.test(entry.name)) continue
    try { out.set(full, statSync(full).mtimeMs) } catch { /* 忽略 */ }
  }
  return out
}


/**
 * 选中豆包内置「即梦」生图插件。
 *
 * 豆包的聊天页默认走「本地电脑」+ 通用文本模型（如 DeepSeek V4.1 Flash）：
 * 提示词发出去它照样"处理"，但产物是文字或本地文件，不会出图 ——
 * 这是这条通道最容易踩的坑，表现为「等待 240 秒没有新的 image 产物」。
 * 生图必须先点插件按钮选中「即梦」。
 */
async function ensureJimeng(cdp, log = () => {}) {
  const selected = await cdp.evaluate(
    "(() => { const ed = document.querySelector('.tiptap.ProseMirror') || document.querySelector('[contenteditable=\"true\"]') || document.querySelector('div[role=\"textbox\"]'); const box = ed && (ed.closest('.guidance-input-content') || ed.closest('form') || ed.parentElement);"
    + " return !!(box && (box.innerText || '').includes('即梦')); })()",
  )
  if (selected) return true

  // 打开插件面板
  const opened = await cdp.evaluate(
    "(() => { const b = document.querySelector('[data-testid=\"general-agent-plugin-button\"]')"
    + " || Array.from(document.querySelectorAll('button')).find((x) => (x.innerText || '').trim() === '插件');"
    + " if (!b) return false; b.click(); return true; })()",
  )
  if (!opened) return false
  await new Promise((r) => setTimeout(r, 1500))

  // 点「即梦」那一行（排除「即梦短剧创作」）
  const clicked = await cdp.evaluate(
    "(() => { const els = Array.from(document.querySelectorAll('div.item-AHZ7rH, li, button'));"
    + " const t = els.find((e) => { const s = (e.innerText || '').trim(); return s.startsWith('即梦') && !s.includes('短剧'); });"
    + " if (!t) return false; t.click(); return true; })()",
  )
  if (!clicked) return false
  await new Promise((r) => setTimeout(r, 2000))
  log('已选中「即梦」插件')
  return true
}

/** 确保豆包在监听调试口；返回 { port, launched }。 */
export async function ensureApp(config = {}, log = () => {}) {
  const port = Number(config.cdpPort || DEFAULT_PORT)
  if (await probe(port)) { log('豆包已在监听调试口 ' + port); return { port, launched: false } }

  const found = config.exe ? { exe: config.exe } : findDesktopApp(['DoubaoWork', 'Doubao'], EXE_CANDIDATES)
  if (!found || !existsSync(found.exe)) {
    throw new Error('找不到豆包可执行文件（可设环境变量 DOUBAO_EXE 或在 config.doubao.exe 指定）')
  }
  const exe = found.exe
  const mode = config.relaunch === undefined ? 'ask' : config.relaunch

  // auto 模式（非显式点名）绝不主动启动/重启客户端：
  // 拉起窗口、等调试口要几十秒，还会抢用户的鼠标焦点，等于替用户做决定。
  if (config.explicit !== true && mode !== true) {
    throw new Error('豆包 没有在调试口上运行。启动或重启它会占窗口、要等几十秒，'
      + 'auto 模式不会替你启动；要用客户端出图请显式指定 channel=doubao，'
      + '或在配置里把 relaunch 设为 true。')
  }
  if (mode === false) {
    throw new Error('豆包没有调试口，且 relaunch=false —— 无法自动化。请用 --remote-debugging-port=' + port + ' 手动启动豆包。')
  }
  if (mode === 'ask') {
    const running = listProcesses().some((p) => /DoubaoWork/i.test(p.name))
    if (running) {
      throw new Error('豆包正在运行但没有调试口。接管需要先关掉再带调试口重启，会打断你正在用的窗口。'
        + '确认后请把配置里的 doubao.relaunch 设为 true，或手动用 --remote-debugging-port=' + port + ' 启动它。')
    }
  }

  log('豆包没有调试口，正在重启它…')
  try { execFileSync('taskkill', ['/F', '/IM', 'DoubaoWork.exe'], { stdio: 'ignore' }) } catch { /* 没在跑就算了 */ }
  await new Promise((r) => setTimeout(r, 2500))
  // 用 WMI 拉起，让豆包脱离本进程的作业对象/进程树。
  // 直接 spawn({detached:true}) 在 DSH 这类受管进程下会被连带回收：
  // 调用方一退出豆包就没了，表现为「重启后 40 秒内调试口仍未就绪」。
  const ps = '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{'
    + "CommandLine='" + exe.replace(/'/g, "''") + " --remote-debugging-port=" + port + "'; "
    + "CurrentDirectory='" + exe.replace(/[\\/][^\\/]+$/, '').replace(/'/g, "''") + "'}; "
    + 'if ($r.ReturnValue -ne 0) { exit 1 }'
  try {
    execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore', timeout: 30_000 })
  } catch {
    // WMI 不可用时退回普通 spawn（部分环境下仍然有效）
    spawn(exe, ['--remote-debugging-port=' + port], { detached: true, stdio: 'ignore', cwd: exe.replace(/[\\/][^\\/]+$/, '') }).unref()
  }

  const deadline = Date.now() + 40_000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1500))
    if (await probe(port)) { log('豆包已带调试口启动'); return { port, launched: true } }
  }
  throw new Error('重启后 40 秒内调试口仍未就绪')
}

/** 一个极简 CDP 客户端（零依赖，用 Node 内置 WebSocket）。 */
export async function connect(port) {
  const list = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
  const page = list.find((t) => t.url.includes('doubaowork-chat/chat')) || list.find((t) => t.type === 'page' && t.url.startsWith('doubaowork://doubaowork-chat'))
  if (!page) throw new Error('豆包里找不到聊天页 target')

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

/** 把提示词送进豆包并等产物落盘。kind: 'image' | 'video' | 'audio' */
export async function runTask({ prompt, kind = 'image', size, dir, config = {}, log = () => {}, writeFile, join: joinFn }) {
  const spec = KINDS[kind]
  if (!spec) throw new Error('未知产物类型：' + kind)

  const chatsDir = config.chatsDir || join(homedir(), 'DoubaoWork', 'chats')
  const { port, launched } = await ensureApp(config, log)
  if (launched) await new Promise((r) => setTimeout(r, 4000))

  const before = listArtifacts(chatsDir, kind)
  log('发送前已有 ' + before.size + ' 个 ' + kind + ' 文件')

  const cdp = await connect(port)
  try {
    // 豆包默认可能是「本地电脑」+ 文本模型：那样它只会写文件/回文字，永远不出图。
    // 生图必须先选中内置「即梦」插件（Seedream），否则整条通道白等。
    if (kind === 'image') {
      const picked = await ensureJimeng(cdp, log)
      if (!picked) log('警告：没选中「即梦」插件，可能退化成文本模型')
    }

    const aspect = kind === 'image' && typeof size === 'string'
      ? (ASPECT_HINT[size.trim()] || (/^\d{3,4}x\d{3,4}$/.test(size.trim()) ? '画幅为 ' + size.trim() + '。' : ''))
      : ''
    const text = spec.prefix + prompt + spec.hint + aspect + MANDATE
    const typed = await cdp.evaluate(
      "(() => { const ed = document.querySelector('.tiptap.ProseMirror') || document.querySelector('[contenteditable=\"true\"]') || document.querySelector('textarea[placeholder]') || document.querySelector('div[role=\"textbox\"]'); if (!ed) return 'no-editor';"
      + " ed.focus(); document.execCommand('selectAll', false, null); document.execCommand('delete', false, null);"
      + " document.execCommand('insertText', false, " + JSON.stringify(text) + ");"
      + " return (ed.innerText || '').trim(); })()",
    )
    if (typed === 'no-editor') throw new Error('豆包页面里找不到输入框（App 改版了？）')
    log('提示词已注入输入框')

    await new Promise((r) => setTimeout(r, 900))
    const clicked = await cdp.evaluate(
      "(() => { const ed = document.querySelector('.tiptap.ProseMirror') || document.querySelector('[contenteditable=\"true\"]') || document.querySelector('div[role=\"textbox\"]'); const tb = ed && (ed.closest('.guidance-input-content') || ed.closest('form') || ed.parentElement);"
      + " if (!tb) return 'no-toolbar'; const bs = Array.from(tb.querySelectorAll('button')).filter(b => !b.disabled);"
      + " if (!bs.length) return 'no-enabled-button'; bs[bs.length - 1].click(); return 'clicked'; })()",
    )
    log('发送：' + clicked)
    if (clicked !== 'clicked') throw new Error('豆包发送按钮不可用：' + clicked)

    const perKind = { image: 240, video: 900, audio: 600 }
    const timeoutSec = Number(config[kind + 'TimeoutSec'] || config.timeoutSec) || perKind[kind]
    const deadline = Date.now() + timeoutSec * 1000
    let waited = 0
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5000))
      waited += 5
      const now = listArtifacts(chatsDir, kind)
      const fresh = [...now.keys()].filter((k) => !before.has(k))
      if (fresh.length > 0) {
        fresh.sort((a, b) => (now.get(b) || 0) - (now.get(a) || 0))
        const files = []
        for (const src of fresh.slice(0, 4)) {
          // 豆包会把 JPEG 字节写成 .png 文件名 —— 按字节定扩展名，别信文件名。
          const head = readFileSync(src).subarray(0, 12)
          let ext = (src.split('.').pop() || spec.ext).toLowerCase()
          if (head[0] === 0xff && head[1] === 0xd8) ext = 'jpg'
          else if (head.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') ext = 'png'
          else if (head.subarray(0, 4).toString('latin1') === 'RIFF') ext = (kind === 'audio' ? 'wav' : 'webp')
          const dst = joinFn(dir, 'doubao-' + kind + '-' + Date.now() + '-' + files.length + '.' + ext)
          copyFileSync(src, dst)
          files.push({ path: dst, bytes: statSync(dst).size, format: ext, source: src })
        }
        return { files, meta: { cdpPort: port, chatsDir, relaunched: launched, kind, waitedSec: waited } }
      }
      log('等待 ' + kind + ' 产物中… ' + waited + 's')
    }
    // 兜底：豆包有时不在 chats 目录落盘（改版/沙箱差异），
    // 但聊天页里的 <img> 一定带着可下载的签名 URL —— 直接从页面抓。
    if (kind === 'image') {
      try {
        const grabbed = await cdp.evaluate(
          "(async () => { const imgs = Array.from(document.querySelectorAll('img')).filter((i) => /flow-imagex|byteimg/.test(i.src || '') && i.naturalWidth > 600);"
          + " const out = []; for (const im of imgs.slice(-2)) { try { const r = await fetch(im.src); const b = await r.blob();"
          + " const d = await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(b); });"
          + " out.push({ dataUrl: d, w: im.naturalWidth, h: im.naturalHeight }); } catch { /* 跳过 */ } } return out; })()",
        )
        if (Array.isArray(grabbed) && grabbed.length) {
          const files = []
          for (const it of grabbed) {
            const b64 = String(it.dataUrl).split(',')[1]
            if (!b64) continue
            const dst = joinFn(dir, 'doubao-' + kind + '-' + Date.now() + '-' + files.length + '.jpg')
            writeFileSync(dst, Buffer.from(b64, 'base64'))
            files.push({ path: dst, bytes: statSync(dst).size, format: 'jpg', source: 'page' })
          }
          if (files.length) {
            log('产物未落盘，已从聊天页直接抓取 ' + files.length + ' 张')
            return { files, meta: { cdpPort: port, chatsDir, relaunched: launched, kind, waitedSec: waited, via: 'page' } }
          }
        }
      } catch { /* 兜底失败就走下面的超时报告 */ }
    }
    // 超时多半是豆包在反问而不是生成 —— 把它最后说的话抓出来，否则用户只看到"超时"。
    let tail = ''
    try {
      tail = await cdp.evaluate("(document.body.innerText || '').slice(-600)")
    } catch { /* 抓不到就算了 */ }
    const lines = String(tail).split('\n').map((s) => s.trim()).filter(Boolean)
    const asked = lines.filter((l) => /[？?]$/.test(l)).slice(-3)
    const hint = asked.length
      ? '豆包似乎反问了你：' + asked.join(' / ')
      : '豆包最后的输出：' + lines.slice(-4).join(' / ').slice(0, 300)
    throw new Error('等待 ' + timeoutSec + ' 秒没有新的 ' + kind + ' 产物。' + hint)
  } finally {
    cdp.close()
  }
}

/** 兼容旧调用：生图。 */
export async function generate(args) {
  return runTask({ ...args, kind: 'image' })
}
