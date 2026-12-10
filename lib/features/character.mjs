/**
 * 角色 / 风格档案 —— 让「同一个人」在多张图里保持一致。
 *
 * 现实：真正的角色一致性要靠 LoRA 训练，那需要几十张素材和一次训练任务。
 * 在那之前，把可控的三件事固化下来，效果已经能看：
 *   1. 参考图（多张，作为视觉锚点）
 *   2. 固定 seed（同模型下姿态分布稳定）
 *   3. 固定描述词（外貌/服装/风格，逐字复用，不让人自由发挥）
 *
 * 档案存在 characters/<id>.json，出图时用 --character <id> 自动注入。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const CHARACTER_DIR = () => process.env.IMAGE_ROUTER_CHARACTERS || join(homedir(), '.dsh', 'image-router', 'characters')

/** 读一个角色档案。 */
export function loadCharacter(id) {
  if (!id) return null
  const file = join(CHARACTER_DIR(), String(id).replace(/[^\w-]/g, '') + '.json')
  if (!existsSync(file)) return null
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

/** 列出全部角色。 */
export function listCharacters() {
  const dir = CHARACTER_DIR()
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => {
      try {
        const d = JSON.parse(readFileSync(join(dir, f), 'utf8'))
        return { id: d.id, name: d.name, refs: (d.refImages || []).length, seed: d.seed }
      } catch { return { id: f.replace(/\.json$/, ''), broken: true } }
    })
  } catch { return [] }
}

/** 保存角色档案。 */
export function saveCharacter(char) {
  const dir = CHARACTER_DIR()
  mkdirSync(dir, { recursive: true })
  const id = String(char.id || '').replace(/[^\w-]/g, '')
  if (!id) throw new Error('角色需要 id（英文字母/数字/连字符）')
  const file = join(dir, id + '.json')
  const data = { ...char, id, updatedAt: new Date().toISOString() }
  writeFileSync(file, JSON.stringify(data, null, 2))
  return { file, id }
}

/**
 * 把角色档案合并进一次生成请求。
 * 返回 { prompt, images, seed } —— 由调用方决定怎么用。
 */
export function applyCharacter(char, request = {}) {
  if (!char) return request
  const promptParts = []
  if (char.description) promptParts.push(char.description)
  if (request.prompt) promptParts.push(request.prompt)
  const images = [...(char.refImages || []), ...((request.images) || [])]
  return {
    ...request,
    prompt: promptParts.join('。'),
    images,
    seed: request.seed !== undefined ? request.seed : char.seed,
    negative: [char.negative, request.negative].filter(Boolean).join(',') || undefined,
  }
}
