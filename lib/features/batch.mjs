/**
 * 批量出图 + 一致性 + 断点续跑。
 *
 * 三个真实痛点：
 *   1. 一张张出太慢 —— 并发（默认 2，别把通道打爆）
 *   2. 同角色/同风格 20 张会跑偏 —— 统一 style 前缀 + 统一参考图 + 固定 seed
 *   3. 跑到第 80 张断了要重来 —— 每张完成就落状态文件，重跑自动跳过
 *
 * 输入支持 CSV（第一列 prompt，可选列 size/count/style）、JSON 数组、纯文本一行一条。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'

export function parseCsv(text) {
  const rows = []
  let row = [], field = '', inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++ }
      else if (ch === '"') inQuotes = false
      else field += ch
    } else if (ch === '"') inQuotes = true
    else if (ch === ',') { row.push(field); field = '' }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = '' }
    else if (ch !== '\r') field += ch
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row) }
  return rows.filter((r) => r.some((c) => String(c).trim().length > 0))
}

export function loadJobs(file) {
  const text = readFileSync(file, 'utf8')
  const ext = file.toLowerCase().split('.').pop()

  if (ext === 'json') {
    const data = JSON.parse(text)
    const arr = Array.isArray(data) ? data : (data.jobs || [])
    return arr.map((it) => (typeof it === 'string' ? { prompt: it } : { ...it, prompt: String(it.prompt || it.text || '') }))
      .filter((it) => it.prompt)
  }

  if (ext === 'csv' || ext === 'tsv') {
    const rows = parseCsv(text)
    if (rows.length === 0) return []
    const header = rows[0].map((h) => h.trim().toLowerCase())
    const hasHeader = header.some((h) => ['prompt', 'text', '描述', '文案'].includes(h))
    const body = hasHeader ? rows.slice(1) : rows
    const idx = (name, fallback) => { const i = header.indexOf(name); return i >= 0 ? i : fallback }
    const pi = hasHeader ? idx('prompt', idx('text', idx('描述', idx('文案', 0)))) : 0
    const si = hasHeader ? idx('size', -1) : -1
    const ci = hasHeader ? idx('count', -1) : -1
    const sti = hasHeader ? idx('style', -1) : -1
    return body.map((r) => ({
      prompt: String(r[pi] || '').trim(),
      ...(si >= 0 && r[si] ? { size: String(r[si]).trim() } : {}),
      ...(ci >= 0 && r[ci] ? { count: Number(r[ci]) || 1 } : {}),
      ...(sti >= 0 && r[sti] ? { style: String(r[sti]).trim() } : {}),
    })).filter((it) => it.prompt)
  }

  return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((prompt) => ({ prompt }))
}

const STATE_VERSION = 1

export function loadState(file) {
  if (!file || !existsSync(file)) return { version: STATE_VERSION, done: {}, spent: 0 }
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return { version: STATE_VERSION, done: {}, spent: 0 } }
}

export function saveState(file, state) {
  if (!file) return
  try { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(state, null, 2)) } catch { /* 存不下就算了 */ }
}

/**
 * 跑一批任务。runner 由上层注入（避免循环依赖）。
 * @param {object} opts { jobs, runner, concurrency, budget, stateFile, onProgress, stylePrefix, reference, seed }
 */
export async function runBatch(opts) {
  const {
    jobs, runner, concurrency = 2, budget = null, stateFile = null,
    onProgress = () => {}, stylePrefix = '', reference = null, seed = null,
  } = opts

  const state = loadState(stateFile)
  state.done = state.done || {}

  const results = []
  const queue = jobs.map((job, index) => ({ job, index }))
  let cursor = 0
  let stopped = null

  const worker = async () => {
    while (true) {
      if (stopped) return
      const item = queue[cursor++]
      if (!item) return

      const key = String(item.index)
      if (state.done[key]) {
        results.push({ index: item.index, status: 'skipped', files: state.done[key].files || [] })
        onProgress({ type: 'skip', index: item.index, total: jobs.length })
        continue
      }

      const enriched = {
        ...item.job,
        prompt: [item.job.prompt, stylePrefix].filter(Boolean).join('。'),
        ...(reference ? { images: [reference] } : {}),
        ...(seed !== null ? { seed } : {}),
      }

      let attempt = 0
      while (attempt < 3) {
        attempt++
        try {
          const out = await runner({ job: enriched, index: item.index, attempt })
          if (budget && out && out.cost) budget.spend(out.cost, '任务 ' + item.index)
          const files = (out && out.files ? out.files : []).map((f) => (f && f.path) || f)
          state.done[key] = { files, at: Date.now(), cost: (out && out.cost) || 0 }
          saveState(stateFile, state)
          results.push({ index: item.index, status: 'ok', files, channel: out && out.channel })
          onProgress({ type: 'ok', index: item.index, total: jobs.length, files, cost: (out && out.cost) || 0 })
          break
        } catch (error) {
          const msg = String((error && error.message) || error)
          const fatal = /预算不足|未配置|找不到|不支持/.test(msg)
          if (fatal || attempt >= 3) {
            results.push({ index: item.index, status: 'failed', error: msg })
            onProgress({ type: 'fail', index: item.index, total: jobs.length, error: msg })
            if (/预算不足/.test(msg)) stopped = msg
            break
          }
          await new Promise((r) => setTimeout(r, 2000 * attempt))
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, 8)) }, () => worker()))
  saveState(stateFile, state)

  return {
    total: jobs.length,
    ok: results.filter((r) => r.status === 'ok').length,
    skipped: results.filter((r) => r.status === 'skipped').length,
    failed: results.filter((r) => r.status === 'failed').length,
    stopped,
    results,
    budget: budget ? budget.summary() : null,
    stateFile,
  }
}
