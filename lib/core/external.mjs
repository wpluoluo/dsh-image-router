/**
 * 外部 provider 插件 —— 真正的 DSH 式插件化。
 *
 * 内核只内置「协议实现」，具体某家服务可以由独立插件包提供：
 *   ~/.dsh/plugins/dsh-image-provider-<name>/
 *        package.json        含 dsh.bundle.patch
 *        cordis.patch.yml    DSH 加载声明
 *        index.js            export default provider 契约对象
 *
 * 装了哪个包就多一家能力，卸了就没了 —— 不需要改内核、不需要改配置。
 * 命名约定 dsh-image-provider-* 是唯一的发现依据。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { assertProvider } from './contract.mjs'

const PREFIX = 'dsh-image-provider-'

/** 插件搜索目录：用户级 + 可通过环境变量追加。 */
export function providerDirs() {
  // 默认只扫内核自带的 providers/；需要额外的插件目录时显式设 DSH_IMAGE_PROVIDER_DIRS
  const dirs = []
  if (process.env.DSH_IMAGE_PROVIDER_DIRS) {
    dirs.push(...process.env.DSH_IMAGE_PROVIDER_DIRS.split(/[;:]/).filter(Boolean))
  }
  return dirs.filter((d) => existsSync(d))
}

/** 列出所有外部 provider 包。 */
export function listExternalPackages() {
  const found = []
  for (const dir of providerDirs()) {
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (!e.isDirectory() || !e.name.startsWith(PREFIX)) continue
      const root = join(dir, e.name)
      const pkgPath = join(root, 'package.json')
      if (!existsSync(pkgPath)) continue
      let pkg = {}
      try { pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) } catch { continue }
      const main = join(root, pkg.main || 'index.js')
      if (!existsSync(main)) continue
      found.push({ name: e.name, root, main, pkg, mtime: statSync(main).mtimeMs })
    }
  }
  return found
}

/**
 * 加载全部外部 provider。坏包只记问题，不影响其他包和内核。
 * @returns {Promise<{ providers: object[], failed: Array<{name:string,error:string}> }>}
 */
export async function loadExternalProviders() {
  const providers = []
  const failed = []
  for (const pkg of listExternalPackages()) {
    try {
      const mod = await import(pathToFileURL(pkg.main).href)
      const p = mod.default || mod.provider || mod
      assertProvider(p, pkg.name)
      providers.push({ ...p, source: 'external', package: pkg.name, config: (pkg.pkg.dsh && pkg.pkg.dsh.config) || {} })
    } catch (error) {
      failed.push({ name: pkg.name, error: String((error && error.message) || error) })
    }
  }
  return { providers, failed }
}

export const PROVIDER_PREFIX = PREFIX
