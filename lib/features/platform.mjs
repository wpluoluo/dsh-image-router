/**
 * 平台适配层 —— 让整套技能换一台机器、换一个系统也能跑通。
 *
 * 原则：
 *   1. **不写死本机事实**。安装路径、端口、模型目录全部靠探测 + 配置 + 环境变量。
 *   2. **跨平台**。Windows / Linux / macOS 各有实现，拿不到的字段就返回 null，不抛错。
 *   3. **优雅降级**。探测不到就说清楚「缺什么、怎么补」，而不是崩。
 *
 * 任何函数都可以用环境变量覆盖：
 *   COMFYUI_HOME        ComfyUI 根目录
 *   COMFYUI_PORT        服务端口（默认 8188）
 *   COMFYUI_MODELS      模型根目录
 *   QWENWORK_EXE / DOUBAO_EXE / WORKBUDDY_EXE   桌面端可执行文件
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, dirname, basename } from 'node:path'
import { homedir } from 'node:os'
import { Socket } from 'node:net'

export const PLATFORM = process.platform // win32 | darwin | linux

/* ------------------------------------------------------------------ *
 * 进程表
 * ------------------------------------------------------------------ */

let processCache = null

/**
 * 列进程：[{ pid, ppid, name, cmd }]
 * 拿不到就返回空数组（调用方按「探测失败」处理，不要崩）。
 */
export function listProcesses({ fresh = false } = {}) {
  if (processCache && !fresh) return processCache
  const out = []
  try {
    if (PLATFORM === 'win32') {
      const raw = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress',
      ], { encoding: 'utf8', timeout: 25000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 })
      const arr = JSON.parse(raw || '[]')
      for (const p of Array.isArray(arr) ? arr : [arr]) {
        out.push({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name || '', cmd: p.CommandLine || '' })
      }
    } else if (PLATFORM === 'linux') {
      for (const entry of readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue
        try {
          const stat = readFileSync('/proc/' + entry + '/stat', 'utf8')
          const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
          const name = stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')'))
          const cmd = readFileSync('/proc/' + entry + '/cmdline', 'utf8').replace(/\0/g, ' ').trim()
          out.push({ pid: Number(entry), ppid: Number(rest[1]) || 0, name, cmd })
        } catch { /* 进程已退出 */ }
      }
    } else {
      const raw = execFileSync('ps', ['-axo', 'pid=,ppid=,comm=,args='], { encoding: 'utf8', timeout: 15000, maxBuffer: 32 * 1024 * 1024 })
      for (const line of raw.split('\n')) {
        const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/)
        if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), name: basename(m[3]), cmd: m[4] || '' })
      }
    }
  } catch { /* 整表拿不到，返回空 */ }
  processCache = out
  return out
}

/** 从某个 pid 向上走进程树，返回 [{pid,name,cmd}]。 */
export function ancestors(pid = process.pid, depth = 8) {
  const table = listProcesses()
  if (table.length === 0) return []
  const byPid = new Map(table.map((p) => [p.pid, p]))
  const chain = []
  let cur = byPid.get(pid)
  for (let i = 0; i < depth && cur && cur.ppid; i++) {
    const parent = byPid.get(cur.ppid)
    if (!parent) break
    chain.push(parent)
    cur = parent
  }
  return chain
}

/* ------------------------------------------------------------------ *
 * 显卡
 * ------------------------------------------------------------------ */

/** 读显存（GB）。拿不到返回 null —— 不要瞎猜，null 会让上层说「无法判定」。 */
export function readVramGB() {
  if (PLATFORM === 'win32') {
    // WMI 的 AdapterRAM 是 32 位字段，超过 4GB 会截断成 4GB，必须读注册表的 64 位值
    try {
      const raw = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        "Get-ChildItem 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}' -ErrorAction SilentlyContinue |"
        + " ForEach-Object { $v=(Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue).'HardwareInformation.qwMemorySize'; if ($v) { $v } } |"
        + ' Select-Object -First 1',
      ], { encoding: 'utf8', timeout: 15000, windowsHide: true }).trim()
      const bytes = Number(raw)
      if (Number.isFinite(bytes) && bytes > 0) return Math.round((bytes / 1073741824) * 10) / 10
    } catch { /* 落到通用探测 */ }
  }
  // NVIDIA / AMD 通用
  for (const [cmd, args] of [
    ['nvidia-smi', ['--query-gpu=memory.total', '--format=csv,noheader,nounits']],
    ['rocm-smi', ['--showmeminfo', 'vram', '--json']],
  ]) {
    try {
      const raw = execFileSync(cmd, args, { encoding: 'utf8', timeout: 12000, windowsHide: true }).trim()
      const mb = Number(String(raw).split(/\r?\n/)[0])
      if (Number.isFinite(mb) && mb > 0) return Math.round((mb / 1024) * 10) / 10
      const j = JSON.parse(raw)
      const first = Object.values(j)[0]
      if (first && first['VRAM Total Memory (B)']) return Math.round((Number(first['VRAM Total Memory (B)']) / 1073741824) * 10) / 10
    } catch { /* 试下一个 */ }
  }
  if (PLATFORM === 'darwin') {
    try {
      const raw = execFileSync('system_profiler', ['SPDisplaysDataType'], { encoding: 'utf8', timeout: 20000 })
      const m = raw.match(/VRAM.*?([\d.]+)\s*(GB|MB)/i)
      if (m) return m[2].toUpperCase() === 'GB' ? Number(m[1]) : Math.round((Number(m[1]) / 1024) * 10) / 10
      if (/Apple\s+M\d/i.test(raw)) return null // 统一内存，没有独立 VRAM 概念
    } catch { /* 忽略 */ }
  }
  return null
}

/** 读显卡名。 */
export function readGpuName() {
  try {
    if (PLATFORM === 'win32') {
      return execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        "(Get-CimInstance Win32_VideoController | Where-Object { $_.Name -match 'NVIDIA|AMD|Radeon|Intel|Apple' } | Select-Object -First 1).Name",
      ], { encoding: 'utf8', timeout: 15000, windowsHide: true }).trim() || null
    }
    if (PLATFORM === 'linux') {
      return execFileSync('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], { encoding: 'utf8', timeout: 12000 }).trim().split(/\r?\n/)[0] || null
    }
    const raw = execFileSync('system_profiler', ['SPDisplaysDataType'], { encoding: 'utf8', timeout: 20000 })
    const m = raw.match(/(?:Chipset Model|Graphics)\s*:\s*(.+)/)
    return m ? m[1].trim() : null
  } catch { return null }
}

/* ------------------------------------------------------------------ *
 * ComfyUI 发现
 * ------------------------------------------------------------------ */

const COMFY_CANDIDATES = {
  win32: [
    'D:\\Comfy-Desktop', 'C:\\Comfy-Desktop', 'C:\\ComfyUI',
    join(homedir(), 'ComfyUI'), join(homedir(), 'Documents', 'ComfyUI'),
  ],
  darwin: [
    '/Applications/ComfyUI.app', join(homedir(), 'ComfyUI'), join(homedir(), 'Documents', 'ComfyUI'),
  ],
  linux: [
    join(homedir(), 'ComfyUI'), '/opt/ComfyUI', '/usr/local/ComfyUI',
  ],
}

/** 在一个目录里找 ComfyUI 的 python 与 main.py（兼容 venv 与系统 python）。 */
function inspectComfyHome(home) {
  const mainPy = ['main.py', join('ComfyUI', 'main.py')].map((p) => join(home, p)).find((p) => existsSync(p))
  if (!mainPy) return null
  const root = dirname(mainPy)
  const pythonCandidates = [
    join(root, '.venv', 'Scripts', 'python.exe'),   // Windows venv
    join(root, '.venv', 'bin', 'python'),           // POSIX venv
    join(root, 'venv', 'bin', 'python'),
    'python3', 'python',
  ]
  const python = pythonCandidates.find((p) => p.includes('/') || p.includes('\\') ? existsSync(p) : true)
  return { home: root, mainPy, python, source: 'scan' }
}

/**
 * 找 ComfyUI 安装。策略从强到弱：
 *   1. 环境变量 COMFYUI_HOME
 *   2. 运行中的进程命令行（python ... main.py）
 *   3. 端口反查：谁在监听 8188，看它的命令行
 *   4. 常见路径扫描
 * 都找不到返回 null —— 上层据此说「没装 / 需要用户指定」。
 */
export function findComfyUI() {
  const envHome = process.env.COMFYUI_HOME
  if (envHome && existsSync(envHome)) {
    const found = inspectComfyHome(envHome)
    if (found) return { ...found, source: 'env:COMFYUI_HOME' }
  }

  const table = listProcesses()
  for (const p of table) {
    if (!/main\.py/i.test(p.cmd) || !/comfy/i.test(p.cmd + ' ' + p.name)) continue
    const m = p.cmd.match(/([^"\s]*ComfyUI[^"\s]*|.comfyui.)[/\\]main\.py/i)
    if (m) {
      const mainPy = m[0].replace(/^["']|["']$/g, '')
      if (existsSync(mainPy)) {
        const root = dirname(mainPy)
        return { home: root, mainPy, python: p.name, source: 'running-process', pid: p.pid }
      }
    }
  }

  for (const base of COMFY_CANDIDATES[PLATFORM] || []) {
    if (!existsSync(base)) continue
    const direct = inspectComfyHome(base)
    if (direct) return direct
    // 形如 D:\Comfy-Desktop\ComfyUI-Installs\<n>\ComfyUI 的多版本布局
    for (const sub of ['ComfyUI-Installs', 'ComfyUI', 'installs']) {
      const dir = join(base, sub)
      if (!existsSync(dir)) continue
      let entries = []
      try { entries = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(dir, e.name)) } catch { continue }
      for (const e of entries) {
        const found = inspectComfyHome(e)
        if (found) return { ...found, source: 'scan:' + base }
      }
    }
  }
  return null
}

/** 解析 ComfyUI 的 extra_model_paths.yaml（只认 base_path + 子目录这两层）。 */
function parseExtraModelPaths(yamlPath) {
  if (!existsSync(yamlPath)) return null
  try {
    const lines = readFileSync(yamlPath, 'utf8').split(/\r?\n/)
    for (const line of lines) {
      const m = line.match(/^\s*base_path\s*:\s*(.+?)\s*$/)
      if (m) return m[1].replace(/^["']|["']$/g, '').replace(/\$\{([A-Z_]+)\}/g, (_, k) => process.env[k] || '')
    }
  } catch { /* 忽略 */ }
  return null
}

/**
 * 找模型根目录。顺序：环境变量 → extra_model_paths.yaml 的 base_path → <comfyHome>/models。
 * 返回 { root, exists, source }。
 */
export function findModelsRoot(comfyHome, extraConfigPath) {
  const envRoot = process.env.COMFYUI_MODELS
  if (envRoot && existsSync(envRoot)) return { root: envRoot, exists: true, source: 'env:COMFYUI_MODELS' }

  // 先找「指向共享模型库」的配置文件，再退回 ComfyUI 自带的 models 目录。
  // 顺序反了会踩坑：Comfy Desktop 的模型常在 ComfyUI-Shared，而 <comfyHome>/models 是空壳。
  const yamlCandidates = []
  if (extraConfigPath) yamlCandidates.push(extraConfigPath)
  // 不依赖 APPDATA 环境变量（某些托管环境里是空的），直接按 home 拼
  if (PLATFORM === 'win32') {
    const roaming = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
    yamlCandidates.push(join(roaming, 'Comfy Desktop', 'shared_model_paths.yaml'))
  }
  if (PLATFORM === 'darwin') yamlCandidates.push(join(homedir(), 'Library', 'Application Support', 'Comfy Desktop', 'shared_model_paths.yaml'))
  if (PLATFORM === 'linux') yamlCandidates.push(join(homedir(), '.config', 'Comfy Desktop', 'shared_model_paths.yaml'))
  if (comfyHome) {
    yamlCandidates.push(join(comfyHome, 'extra_model_paths.yaml'))
    yamlCandidates.push(join(dirname(comfyHome), 'extra_model_paths.yaml'))
    yamlCandidates.push(join(dirname(dirname(comfyHome)), 'extra_model_paths.yaml'))
  }

  for (const c of yamlCandidates) {
    if (!c || !existsSync(c)) continue
    const base = parseExtraModelPaths(c)
    if (base && existsSync(base)) {
      const modelsDir = join(base, 'models')
      return { root: existsSync(modelsDir) ? modelsDir : base, exists: true, source: 'yaml:' + c }
    }
  }

  if (comfyHome) {
    const own = join(comfyHome, 'models')
    if (existsSync(own)) {
      // 空目录不算找到：很多安装的 models 只是个占位
      let hasAny = false
      try {
        for (const sub of readdirSync(own, { withFileTypes: true })) {
          if (!sub.isDirectory()) continue
          const d = join(own, sub.name)
          if (readdirSync(d).length > 0) { hasAny = true; break }
        }
      } catch { /* 忽略 */ }
      if (hasAny) return { root: own, exists: true, source: 'comfyui-models-dir' }
      return { root: own, exists: false, source: 'comfyui-models-dir-empty' }
    }
  }
  return { root: null, exists: false, source: 'none' }
}


/**
 * 判断一个工作流文件是不是 **API 格式**（能直接 POST 给 /prompt）。
 * API 格式是平铺的 { "<nodeId>": { class_type, inputs } }；
 * UI 格式（Comfy 编辑器保存的）含 nodes/links 数组，提交接口会 400。
 */
export function isApiWorkflow(path) {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'))
    if (Array.isArray(data.nodes)) return false          // UI 格式
    const values = Object.values(data)
    if (values.length === 0) return false
    // 允许 _profiles / _nodes 这类元数据字段，只要至少有两个真节点
    const nodes = values.filter((v) => v && typeof v === 'object' && typeof v.class_type === 'string')
    return nodes.length >= 2
  } catch { return false }
}

/**
 * 找 ComfyUI 的工作流。优先级：
 *   1. 文件名带 -api 且确实是 API 格式
 *   2. 目录里任何确实是 API 格式的
 *   3. 都没有就返回 null —— 让上层明确报「缺 API 格式工作流」，
 *      而不是拿一个 UI 格式的假装能用（提交时才 400，排查成本更高）。
 */
export function findWorkflow(comfyHome, hint = /z.?image|turbo|flux|sdxl|qwen/i) {
  // 安装布局多变（ComfyUI-Installs/<n>/ComfyUI、ComfyUI-Batch、Desktop 版…），
  // 所以从 ComfyUI 目录往上走 4 层，每层都看有没有 workflows 目录。
  const dirs = []
  if (comfyHome) {
    let cur = comfyHome
    for (let i = 0; i < 5; i++) {
      dirs.push(join(cur, 'workflows'))
      dirs.push(join(cur, 'ComfyUI-Batch', 'workflows'))
      const up = dirname(cur)
      if (up === cur) break
      cur = up
    }
    dirs.push(join(comfyHome, 'user', 'default', 'workflows'))
  }
  const pool = []
  for (const dir of dirs) {
    try {
      for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) pool.push(join(dir, f))
    } catch { /* 目录不存在 */ }
  }
  // 主力模型优先：z-image / turbo / sdxl / flux 比「精修/放大这类辅助工作流」更该当默认
  const PRIMARY = /z.?image|turbo|sdxl|flux/i
  const ranked = pool
    .map((p) => {
      const name = basename(p)
      return {
        path: p,
        api: isApiWorkflow(p),
        primary: PRIMARY.test(name),
        named: hint.test(name),
        apiNamed: /-api\.json$/i.test(name),
      }
    })
    .filter((x) => x.api)
  if (ranked.length === 0) return null
  ranked.sort((a, b) =>
    (b.primary ? 1 : 0) - (a.primary ? 1 : 0)
    || (b.apiNamed ? 1 : 0) - (a.apiNamed ? 1 : 0)
    || (b.named ? 1 : 0) - (a.named ? 1 : 0)
    || a.path.localeCompare(b.path))
  return { path: ranked[0].path, source: 'scan', apiFormat: true }
}

/* ------------------------------------------------------------------ *
 * 桌面客户端发现
 * ------------------------------------------------------------------ */

/**
 * 找一个桌面端 App 的可执行文件。
 * @param {string[]} names 进程名正则源（如 ['QwenWorkCN', 'qwenwork']）
 * @param {string[]} extraPaths 额外候选路径（可来自配置）
 */
export function findDesktopApp(names, extraPaths = []) {
  const table = listProcesses()
  for (const p of table) {
    if (!p.cmd) continue
    if (names.some((n) => new RegExp('^' + n + '(\\.exe)?$', 'i').test(p.name))) {
      const m = p.cmd.match(/^"([^"]+\.exe)"/i) || p.cmd.match(/^([^\s]+\.exe)/i)
      const exe = m ? m[1] : null
      if (exe && existsSync(exe)) return { exe, source: 'running-process', pid: p.pid }
    }
  }
  for (const p of extraPaths) {
    if (p && existsSync(p)) return { exe: p, source: 'config' }
  }
  return null
}

/* ------------------------------------------------------------------ *
 * 端口
 * ------------------------------------------------------------------ */

/** 探本地端口是否在监听。 */
export function portOpen(port, host = '127.0.0.1', timeoutMs = 1200) {
  return new Promise((resolve) => {
    const socket = new Socket()
    socket.setTimeout(timeoutMs)
    socket.on('connect', () => { socket.destroy(); resolve(true) })
    socket.on('error', () => resolve(false))
    socket.on('timeout', () => { socket.destroy(); resolve(false) })
    socket.connect(port, host)
  })
}

/** 探一个 HTTP 服务是否就绪（返回 JSON 或 null）。 */
export async function httpJson(url, timeoutMs = 4000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    if (!r.ok) return null
    return await r.json()
  } catch { return null }
}

/* ------------------------------------------------------------------ *
 * 系统概况
 * ------------------------------------------------------------------ */

/** 一次性拿到平台概况，给 --doctor 用。 */
export function systemProfile() {
  const comfy = findComfyUI()
  const models = findModelsRoot(comfy ? comfy.home : null)
  return {
    platform: PLATFORM,
    arch: process.arch,
    node: process.version,
    home: homedir(),
    shell: process.env.SHELL || process.env.ComSpec || null,
    comfyui: comfy,
    modelsRoot: models,
    vramGB: readVramGB(),
    gpuName: readGpuName(),
  }
}
