#!/usr/bin/env node
/**
 * 把插件 lib 打成一份自包含的技能包。
 *
 * 为什么要这个：插件和技能曾经各存一份代码，靠手工复制同步，必然分叉。
 * 现在源码只有一份（plugins/dsh-image-router/lib），技能包由这个脚本生成。
 *
 * 用法：
 *   node build-skill.mjs                     # 同步到 ~/.dsh/skills/image-router
 *   node build-skill.mjs --out D:/pkg        # 输出到别处（上架打包用）
 */
import { cpSync, mkdirSync, writeFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const LIB = join(HERE, 'lib')
const args = process.argv.slice(2)
const outIdx = args.indexOf('--out')
const OUT = outIdx >= 0 ? resolve(args[outIdx + 1]) : join(homedir(), '.dsh', 'skills', 'image-router')
const SCRIPTS = join(OUT, 'scripts')

if (!existsSync(LIB)) { console.error('找不到 lib 目录：' + LIB); process.exit(1) }
mkdirSync(SCRIPTS, { recursive: true })

// 1) 复制 core / providers / features
for (const dir of ['core', 'providers', 'features']) {
  cpSync(join(LIB, dir), join(SCRIPTS, dir), { recursive: true })
}
// 2) 复制根级实现文件（通道实现 + 协议适配）
const rootFiles = readdirSync(LIB).filter((f) => f.endsWith('.mjs') && f !== 'index.mjs')
for (const f of rootFiles) cpSync(join(LIB, f), join(SCRIPTS, f))

// 3) 生成技能侧的 CLI 入口（薄壳，指向 features）
writeFileSync(join(SCRIPTS, 'imagegen.mjs'), [
  '#!/usr/bin/env node',
  '/** 技能侧 CLI 入口 —— 由 build-skill.mjs 生成，请勿手改。',
  ' * 真正实现在同目录的 core/ providers/ features/ 里。 */',
  "import '../imagegen-cli.mjs'",
  '',
].join('\n'), 'utf8')

// 4) 旧的手写副本清掉，避免和新结构混在一起
for (const stale of ['qoder-cli.mjs']) {
  const p = join(SCRIPTS, stale)
  if (existsSync(p)) rmSync(p)
}

console.log('技能包已生成：' + OUT)
console.log('  core/ providers/ features/ + ' + rootFiles.length + ' 个根级模块')
console.log('  记得同步 imagegen-cli.mjs（真正的 CLI 实现）')
