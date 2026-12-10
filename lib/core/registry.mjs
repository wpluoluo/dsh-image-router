/**
 * 通道注册表 —— 自动发现 providers/ 下的所有插件。
 *
 * 新增一家服务 = 往 providers/ 放一个文件，不需要改这里。
 * 加载顺序按文件名排序，保证结果稳定可复现。
 */
import { readdirSync, renameSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assertProvider } from './contract.mjs'
import { loadExternalProviders } from './external.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const PROVIDERS_DIR = join(HERE, '..', 'providers')

let cache = null

/** 加载全部 provider。失败会指出具体文件和原因，不让坏插件拖垮整个系统。 */
export async function loadProviders({ fresh = false } = {}) {
  if (cache && !fresh) return cache
  // 先收外部插件包（装了才生效），再收内置实现
  // 自由装卸：providers/ 下的 .mjs 视为启用；改名为 .mjs.off 即为停用（不删代码也能关）
  let files = []
  let disabled = []
  try {
    const all = readdirSync(PROVIDERS_DIR)
    files = all.filter((f) => f.endsWith('.mjs') && !f.startsWith('_'))
    disabled = all.filter((f) => f.endsWith('.mjs.off')).map((f) => f.replace(/\.off$/, ''))
  } catch { files = [] }
  const providers = []
  const failed = []
  for (const file of files.sort()) {
    try {
      const mod = await import(pathToFileURL(join(PROVIDERS_DIR, file)).href)
      const p = mod.default || mod
      assertProvider(p, file)
      providers.push({ ...p, file })
    } catch (error) {
      failed.push({ file, error: String((error && error.message) || error) })
    }
  }
  // 外部插件包：~/.dsh/plugins/dsh-image-provider-*
  // 外部包优先：同 id 时用插件包替换内置实现，方便灰度/定制，也保证「装了插件就按插件跑」
  const ext = await loadExternalProviders()
  for (const p of ext.providers) {
    const at = providers.findIndex((x) => x.id === p.id)
    const entry = { ...p, file: p.package }
    if (at >= 0) providers[at] = entry
    else providers.push(entry)
  }
  for (const f of ext.failed) failed.push({ file: f.name, error: f.error })

  cache = providers
  if (failed.length > 0) providers.failed = failed
  if (disabled.length > 0) providers.disabled = disabled
  return providers
}

/** 按 id 取。 */
export async function getProvider(id) {
  const list = await loadProviders()
  return list.find((p) => p.id === id) || null
}

/**
 * 挑 provider：显式指定优先；否则按 match 分数从高到低。
 * @param {object} opts { kind, id, cred, config }
 */
export async function selectProviders({ kind, id, cred = {}, config = {} } = {}) {
  const all = await loadProviders()
  const usable = all.filter((p) => p.kinds.includes(kind))
  if (id) {
    const one = usable.find((p) => p.id === id)
    return one ? [one] : []
  }
  const scored = usable.map((p) => {
    let score = 0
    try { score = typeof p.match === 'function' ? Number(p.match({ cred, config })) || 0 : 0 } catch { score = 0 }
    return { p, score }
  })
  return scored.sort((a, b) => b.score - a.score).filter((s) => s.score > 0).map((s) => s.p)
}

/** 能力总览，给 --doctor 用。 */
export async function capabilities() {
  const all = await loadProviders()
  const out = {}
  for (const k of ['image', 'video', 'audio']) out[k] = all.filter((p) => p.kinds.includes(k)).map((p) => p.id)
  return { providers: all.map((p) => ({ id: p.id, label: p.label, kinds: p.kinds, remote: p.remote !== false })), byKind: out }
}

/**
 * 自由装卸：改个文件名就完成启用/停用，源码不用动。
 *   启用 = providers/<id>.mjs
 *   停用 = providers/<id>.mjs.off
 */
export function setProviderEnabled(id, enabled) {
  const base = id.replace(/\.mjs(\.off)?$/, '')
  const on = join(PROVIDERS_DIR, base + '.mjs')
  const off = join(PROVIDERS_DIR, base + '.mjs.off')
  try {
    if (enabled && existsSync(off)) renameSync(off, on)
    else if (!enabled && existsSync(on)) renameSync(on, off)
    else return { changed: false, id: base, enabled }
    cache = null
    return { changed: true, id: base, enabled }
  } catch (error) {
    return { changed: false, id: base, enabled, error: String((error && error.message) || error) }
  }
}

/** 列出全部 provider 的启用状态。 */
export function providerStatus() {
  const out = []
  let all = []
  try { all = readdirSync(PROVIDERS_DIR) } catch { return out }
  for (const f of all.filter((x) => /\.mjs(\.off)?$/.test(x) && !x.startsWith('_'))) {
    out.push({ id: f.replace(/\.mjs(\.off)?$/, ''), enabled: f.endsWith('.mjs'), file: f })
  }
  return out.sort((a, b) => a.id.localeCompare(b.id))
}
