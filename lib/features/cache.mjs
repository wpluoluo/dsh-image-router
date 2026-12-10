/**
 * 结果缓存 —— 同样的请求不重复花钱。
 *
 * 真实场景里会反复跑同一批提示词（调参数、重试、换通道对比），
 * 每次都调用意味着每次都扣费。这里按内容哈希缓存产物路径。
 *
 * 规则：
 *   - key 由 产物类型 + 提示词 + 尺寸 + 种子 + 通道 + 模型 算出
 *   - 只缓存**还在磁盘上**的结果，文件删了自动失效
 *   - 默认开启，--no-cache 可临时绕过，--refresh 强制重跑
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const CACHE_DIR = () => process.env.IMAGE_ROUTER_CACHE || join(homedir(), '.dsh', 'image-router', 'cache')

/** 由请求内容算缓存键。 */
export function cacheKey(parts) {
  const material = JSON.stringify({
    kind: parts.kind || 'image',
    prompt: parts.prompt || '',
    size: parts.size || '',
    count: parts.count || 1,
    duration: parts.duration || '',
    channel: parts.channel || '',
    model: parts.model || '',
    seed: parts.seed === undefined ? '' : parts.seed,
    images: (parts.images || []).map((i) => (typeof i === 'string' ? i : i && i.path ? i.path : 'inline')),
  })
  return createHash('sha256').update(material).digest('hex').slice(0, 32)
}

/** 查缓存；文件都还在才算命中。 */
export function getCached(key) {
  const file = join(CACHE_DIR(), key + '.json')
  if (!existsSync(file)) return null
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    const files = (data.files || []).filter((f) => f && f.path && existsSync(f.path))
    if (files.length === 0 || files.length !== (data.files || []).length) return null
    return { ...data, files, hit: true }
  } catch { return null }
}

/** 写缓存。 */
export function setCached(key, payload) {
  try {
    mkdirSync(CACHE_DIR(), { recursive: true })
    writeFileSync(join(CACHE_DIR(), key + '.json'), JSON.stringify({ ...payload, cachedAt: new Date().toISOString() }, null, 2))
    return true
  } catch { return false }
}

/** 统计缓存规模（供 --doctor 展示）。 */
export function cacheStats() {
  const dir = CACHE_DIR()
  if (!existsSync(dir)) return { entries: 0, dir }
  try {
    return { entries: readdirSync(dir).filter((f) => f.endsWith('.json')).length, dir }
  } catch { return { entries: 0, dir } }
}
