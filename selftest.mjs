#!/usr/bin/env node
/**
 * 规范自检 —— 上架 / 交付前必须全绿。
 *
 * 检查的是**可移植性**，不是功能（功能靠 --doctor 和真实出图验）：
 *   1. 每个模块能否加载
 *   2. provider 是否符合契约（缺字段当场报）
 *   3. 有没有把本机绝对路径当成**唯一来源**（兜底候选允许，但必须带标注）
 *   4. 有没有在 ESM 里用 require
 *   5. 有没有直接依赖 APPDATA 这类可能为空的环境变量
 *
 * 用法：node selftest.mjs [--verbose]
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const verbose = process.argv.includes('--verbose')
const results = []
const add = (ok, name, detail = '') => results.push({ ok, name, detail })

// 找 lib 目录（插件根）或 scripts 目录（技能内）
const CANDIDATES = [join(HERE, 'lib'), join(HERE, 'scripts'), HERE]
const ROOT = CANDIDATES.find((d) => existsSync(join(d, 'providers'))) || CANDIDATES[0]
const MODULE_DIRS = ['core', 'providers', 'features'].map((d) => join(ROOT, d)).filter(existsSync)

function collectMjs(dir, out = [], base = ROOT) {
  let items = []
  try { items = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const it of items) {
    if (it.name === 'node_modules') continue
    const full = join(dir, it.name)
    if (it.isDirectory()) { collectMjs(full, out, base); continue }
    if (it.name.endsWith('.mjs')) out.push(full)
  }
  return out
}

// 1) 模块可加载
const files = [join(ROOT, 'relay.mjs'), ...MODULE_DIRS.flatMap((d) => collectMjs(d))].filter(existsSync)
for (const f of files) {
  const rel = relative(ROOT, f).replace(/\\/g, '/')
  try {
    const mod = await Promise.race([
      import(pathToFileURL(f).href),
      new Promise((_, rej) => setTimeout(() => rej(new Error('import 超时 20s')), 20000)),
    ])
    // provider 契约
    if (rel.startsWith('providers/')) {
      const p = mod.default || mod
      const need = ['id', 'label', 'kinds', 'run']
      const missing = need.filter((k) => p[k] === undefined)
      add(missing.length === 0, rel + ' 契约完整', missing.length ? '缺 ' + missing.join(', ') : '')
      if (p.kinds) add(Array.isArray(p.kinds) && p.kinds.length > 0, rel + ' kinds 合法')
    } else {
      add(true, rel + ' 可加载')
    }
  } catch (error) {
    add(false, rel + ' 可加载', String(error.message).slice(0, 160))
  }
}

// 2) 硬编码路径 / require / APPDATA
const ALLOW_HINT = /CANDIDATES|candidates|候选|兜底|portable-ok|默认扫|示例|fallback|IF NOT EXIST|SET "|placeholder|replace\(|RegExp|match\(/i
const SCHEME = /https?:|file:\/\/|data:|blob:|wss?:|HKLM:|HKCU:|HKCR:|[a-z][a-z0-9+.-]*:\/\//i

for (const f of files) {
  const rel = relative(ROOT, f).replace(/\\/g, '/')
  const lines = readFileSync(f, 'utf8').split(/\r?\n/)

  const reqHits = lines.map((l, i) => ({ l, i: i + 1 })).filter((x) => /[^.\w]require\s*\(/.test(x.l))
  if (!/selftest\.mjs$/.test(rel)) add(reqHits.length === 0, rel + ' 无 require()', reqHits.map((x) => 'L' + x.i).join(','))

  const appdataHits = lines.map((l, i) => ({ l, i: i + 1 }))
    .filter((x) => /process\.env\.APPDATA/.test(x.l) && !/homedir\(\)/.test(x.l))
  add(appdataHits.length === 0, rel + ' 不直接依赖 APPDATA', appdataHits.map((x) => 'L' + x.i).join(','))

  const absHits = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!/[A-Za-z]:[\\/]/.test(line)) continue
    if (/^\s*(\*|\/\/)/.test(line)) continue
    if (SCHEME.test(line)) continue                       // URL / 协议 / 注册表键
    if (/join\(|homedir\(|process\.env/.test(line)) continue
    const ctx = lines.slice(Math.max(0, i - 8), i + 4).join('\n')
    if (ALLOW_HINT.test(ctx)) continue                    // 带兜底标注的候选
    absHits.push('L' + (i + 1))
  }
  add(absHits.length === 0, rel + ' 无裸硬编码路径', absHits.join(','))
}

// 3) 汇总
const failed = results.filter((r) => !r.ok)
for (const r of results) {
  if (!r.ok) console.log('✗ ' + r.name + (r.detail ? '  → ' + r.detail : ''))
  else if (verbose) console.log('✓ ' + r.name)
}
console.log('')
console.log(failed.length === 0
  ? '通过：' + results.length + ' 项检查全绿（扫描 ' + files.length + ' 个模块）'
  : '失败：' + failed.length + ' / ' + results.length + ' 项')
process.exitCode = failed.length === 0 ? 0 : 1
