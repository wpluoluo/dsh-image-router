#!/usr/bin/env node
/**
 * 宿主探测 —— 判断当前 agent 跑在哪个平台的壳里。
 *
 * 为什么必须先判宿主：
 *   千问办公 / 豆包 / Qoder / WorkBuddy 本身就有内置生图能力。
 *   如果技能在这几个壳里还去 CDP 驱动它们自己的客户端，就是「自己调自己」：
 *   轻则重复开窗口、白等几分钟，重则把用户正在用的会话打断。
 *   所以技能的第一步永远是 detectHost()，宿主自带能力就交给宿主。
 *
 * 输出（JSON）：
 *   { host, confidence, signals[], builtinMedia, avoidChannel, strategy }
 *
 *   host          qianwen | doubao | qoder | workbuddy | dsh | cli
 *   builtinMedia  宿主是否自带生图/生视频能力
 *   avoidChannel  本次不要用的通道（避免自己调自己）
 *   strategy      host-builtin（直接用宿主能力）| channel-chain（走外部通道链）
 *
 * 用法：
 *   node detect-host.mjs            # 打印 JSON
 *   node detect-host.mjs --quiet    # 只打印 host 名
 *   也可 import { detectHost } from './detect-host.mjs'
 */
import { existsSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'

/** 各平台的特征：环境变量前缀、进程名、工作目录特征、是否自带媒体能力。 */
const HOSTS = {
  qianwen: {
    label: '千问办公',
    envPrefixes: ['QWENWORK_'],
    envKeys: ['QWENWORK_TOKEN', 'QWENWORK_SESSION_ID', 'QWENWORK_HOME'],
    processNames: [/^QwenWorkCN(\.exe)?$/i, /^qwenwork(\.exe)?$/i, /^qwenworkhelper(\.exe)?$/i],
    cwdMarkers: ['.qwenworkcn', 'QwenWorkCN'],
    builtinMedia: true,
    avoidChannel: 'qianwen',
    builtinHint: '直接用宿主内置的 qwenwork_router（先 list / params 再 run），不要走 CDP 调千问办公自己',
  },
  doubao: {
    label: '豆包',
    envPrefixes: ['DOUBAO_'],
    envKeys: ['DOUBAO_SESSION_ID', 'DOUBAO_WORKSPACE'],
    processNames: [/^DoubaoWork(\.exe)?$/i, /^Doubao(\s|$)/i],
    cwdMarkers: ['DoubaoWork'],
    builtinMedia: true,
    avoidChannel: 'doubao',
    builtinHint: '直接在对话里要图/视频/音频，宿主自带生成能力，不要走 CDP 调豆包自己',
  },
  qoder: {
    label: 'Qoder',
    envPrefixes: ['QODER_'],
    envKeys: ['QODER_SESSION_ID', 'QODER_HOME'],
    processNames: [/^qoder(cli|clicn)?(\.exe)?$/i, /^Qoder(\.exe)?$/i],
    cwdMarkers: ['.qoder'],
    builtinMedia: true,
    avoidChannel: 'qoder',
    builtinHint: '直接用宿主内置的 ImageGen，不要走 qodercli 递归调自己',
  },
  workbuddy: {
    label: 'WorkBuddy',
    envPrefixes: ['CODEBUDDY_', 'WORKBUDDY_'],
    envKeys: ['CODEBUDDY_HOST', 'WORKBUDDY_SESSION_ID'],
    processNames: [/^WorkBuddy(-app)?(\.exe)?$/i, /^codebuddy/i],
    cwdMarkers: ['.workbuddy'],
    builtinMedia: true,
    avoidChannel: 'workbuddy',
    builtinHint: '直接用宿主内置 ImageGen，不要走 CDP 调 WorkBuddy 自己',
  },
  dsh: {
    label: 'DSH',
    envPrefixes: ['DSH_'],
    envKeys: ['DSH_SESSION_ID', 'DSH_PROFILE'],
    processNames: [/^DeepSeek Harness(\.exe)?$/i, /^dsh(\.exe)?$/i],
    cwdMarkers: [],
    builtinMedia: false,
    avoidChannel: null,
    builtinHint: '',
  },
  cli: {
    label: '通用 CLI',
    envPrefixes: [],
    envKeys: [],
    processNames: [],
    cwdMarkers: [],
    builtinMedia: false,
    avoidChannel: null,
    builtinHint: '',
  },
}

/** 读进程名（跨平台，失败返回空串）。 */
function processName(pid) {
  if (!pid || pid <= 0) return ''
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        '(Get-CimInstance Win32_Process -Filter "ProcessId=' + pid + '").Name',
      ], { encoding: 'utf8', timeout: 8000, windowsHide: true })
      return out.trim()
    }
    return readFileSync('/proc/' + pid + '/comm', 'utf8').trim()
  } catch {
    return ''
  }
}

/** 读父进程 pid（Windows 走 PowerShell，Linux/macOS 读 /proc 或 ps）。 */
function parentPid(pid) {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        '(Get-CimInstance Win32_Process -Filter "ProcessId=' + pid + '").ParentProcessId',
      ], { encoding: 'utf8', timeout: 8000, windowsHide: true })
      const n = Number(out.trim())
      return Number.isFinite(n) && n > 0 ? n : 0
    }
    if (existsSync('/proc/' + pid + '/stat')) {
      const stat = readFileSync('/proc/' + pid + '/stat', 'utf8')
      const parts = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      return Number(parts[1]) || 0
    }
    const out = execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 })
    return Number(out.trim()) || 0
  } catch {
    return 0
  }
}

/** 向上走进程树，收集祖先进程名（最多 8 层）。 */
function ancestorNames(startPid = process.pid, depth = 8) {
  const names = []
  let pid = startPid
  for (let i = 0; i < depth; i++) {
    pid = parentPid(pid)
    if (!pid || pid <= 1) break
    const name = processName(pid)
    if (!name) break
    names.push(name)
  }
  return names
}

/**
 * 探测当前宿主。
 * @param {{ cwd?: string, ancestors?: string[], env?: NodeJS.ProcessEnv, skipProcessScan?: boolean }} opts
 */
export function detectHost(opts = {}) {
  const env = opts.env || process.env
  const cwd = opts.cwd || process.cwd()
  const ancestors = opts.ancestors || (opts.skipProcessScan ? [] : ancestorNames())

  const scores = {}
  const signals = []
  for (const key of Object.keys(HOSTS)) scores[key] = 0

  // 1) 环境变量：最强信号（宿主给子进程注入的会话上下文）
  for (const [key, spec] of Object.entries(HOSTS)) {
    for (const k of spec.envKeys) {
      if (env[k]) { scores[key] += 5; signals.push('env:' + k) }
    }
    for (const prefix of spec.envPrefixes) {
      const hit = Object.keys(env).find((k) => k.startsWith(prefix) && env[k])
      if (hit) { scores[key] += 2; signals.push('env~:' + hit) }
    }
  }

  // 2) 祖先进程名：次强（CDP/CLI 拉起的子进程一定能看到宿主）。
  //    同一宿主只计一次 —— 否则 DSH 这种自己套自己好几层的进程会靠层数刷分。
  const matchedHosts = new Set()
  for (const name of ancestors) {
    for (const [key, spec] of Object.entries(HOSTS)) {
      if (spec.processNames.some((re) => re.test(name))) {
        if (!matchedHosts.has(key)) {
          matchedHosts.add(key)
          scores[key] += 4
          signals.push('proc:' + name)
        }
        break
      }
    }
  }

  // 3) 工作目录特征：弱信号（agent 的 cwd 常在宿主的工作区里）
  for (const [key, spec] of Object.entries(HOSTS)) {
    for (const marker of spec.cwdMarkers) {
      if (cwd.includes(marker)) { scores[key] += 1; signals.push('cwd:' + marker) }
    }
  }

  // 4) 本进程自身就是宿主 CLI 时（qwenwork.exe tools 这类）
  const selfName = processName(process.pid)
  if (selfName) {
    for (const [key, spec] of Object.entries(HOSTS)) {
      if (spec.processNames.some((re) => re.test(selfName))) {
        scores[key] += 6
        signals.push('self:' + selfName)
      }
    }
  }

  let best = 'cli'
  let bestScore = 0
  for (const [key, score] of Object.entries(scores)) {
    if (score > bestScore) { best = key; bestScore = score }
  }

  const spec = HOSTS[best] || HOSTS.cli
  const confidence = bestScore >= 7 ? 'high' : bestScore >= 3 ? 'medium' : 'low'
  const strategy = spec.builtinMedia && confidence !== 'low' ? 'host-builtin' : 'channel-chain'

  return {
    host: best,
    label: spec.label,
    confidence,
    score: bestScore,
    signals: [...new Set(signals)],
    builtinMedia: spec.builtinMedia,
    avoidChannel: spec.avoidChannel,
    strategy,
    builtinHint: spec.builtinHint,
    ancestors,
  }
}

/** 给通道链用：返回本次不该走的通道（避免自己调自己）。 */
export function channelsToSkip(hostInfo) {
  return hostInfo && hostInfo.avoidChannel ? [hostInfo.avoidChannel] : []
}

const isMain = (() => {
  try { return process.argv[1] && import.meta.url === new URL('file://' + process.argv[1].replace(/\\/g, '/')).href }
  catch { return false }
})()

if (isMain) {
  const info = detectHost()
  if (process.argv.includes('--quiet')) console.log(info.host)
  else console.log(JSON.stringify(info, null, 2))
}
