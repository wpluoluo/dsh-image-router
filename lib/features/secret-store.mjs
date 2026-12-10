/**
 * 密钥存储 —— 不再明文落盘。
 *
 * Windows 用 DPAPI（CryptProtectData）加密，密文只能被同一台机器的同一个用户解开；
 * 拷走文件也解不了。其他平台没有等价能力时降级为明文并明确标注，不假装安全。
 *
 * 用法：
 *   node secret-store.mjs set relay.apiKey sk-xxx
 *   node secret-store.mjs get relay.apiKey
 *   node secret-store.mjs list
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const SECRET_FILE = () => process.env.IMAGE_ROUTER_SECRETS || join(homedir(), '.dsh', 'image-router', 'secrets.json')

function readStore() {
  const f = SECRET_FILE()
  if (!existsSync(f)) return { version: 1, platform: process.platform, entries: {} }
  try { return JSON.parse(readFileSync(f, 'utf8')) } catch { return { version: 1, entries: {} } }
}

function writeStore(data) {
  const f = SECRET_FILE()
  mkdirSync(join(f, '..'), { recursive: true })
  writeFileSync(f, JSON.stringify(data, null, 2), { mode: 0o600 })
}

/** 用 DPAPI 加密（Windows）。失败返回 null。 */
function dpapiProtect(plain) {
  if (process.platform !== 'win32') return null
  try {
    const b64 = Buffer.from(plain, 'utf8').toString('base64')
    const ps = [
      'Add-Type -AssemblyName System.Security',
      "$b=[Convert]::FromBase64String('" + b64 + "')",
      '$p=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
      '[Convert]::ToBase64String($p)',
    ].join('; ')
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 30000, windowsHide: true }).trim()
    return out || null
  } catch { return null }
}

function dpapiUnprotect(cipherB64) {
  if (process.platform !== 'win32') return null
  try {
    const ps = [
      'Add-Type -AssemblyName System.Security',
      "$b=[Convert]::FromBase64String('" + cipherB64 + "')",
      '$p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
      '[System.Text.Encoding]::UTF8.GetString($p)',
    ].join('; ')
    return execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 30000, windowsHide: true }).trim()
  } catch { return null }
}

/** 存一个密钥。 */
export function saveSecret(name, value) {
  const store = readStore()
  const cipher = dpapiProtect(String(value))
  store.entries[name] = cipher
    ? { scheme: 'dpapi', data: cipher, at: new Date().toISOString() }
    : { scheme: 'plain', data: String(value), at: new Date().toISOString(), warning: '本机无 DPAPI，明文存储' }
  writeStore(store)
  return { name, scheme: store.entries[name].scheme, warning: store.entries[name].warning }
}

/** 取一个密钥。 */
export function loadSecret(name) {
  const store = readStore()
  const entry = store.entries[name]
  if (!entry) return null
  if (entry.scheme === 'dpapi') return dpapiUnprotect(entry.data)
  return entry.data
}

/** 列出已存的键名（不返回值）。 */
export function listSecrets() {
  const store = readStore()
  return Object.entries(store.entries).map(([name, e]) => ({ name, scheme: e.scheme, at: e.at, warning: e.warning }))
}

/** 删掉一个。 */
export function removeSecret(name) {
  const store = readStore()
  if (!store.entries[name]) return false
  delete store.entries[name]
  writeStore(store)
  return true
}

const isMain = (() => {
  try { return process.argv[1] && import.meta.url === new URL('file://' + process.argv[1].replace(/\\/g, '/')).href }
  catch { return false }
})()
if (isMain) {
  const [cmd, name, value] = process.argv.slice(2)
  if (cmd === 'set' && name && value) console.log(JSON.stringify(saveSecret(name, value)))
  else if (cmd === 'get' && name) { const v = loadSecret(name); console.log(v ? '已取到（' + v.length + ' 字符）' : '不存在') }
  else if (cmd === 'list') console.log(JSON.stringify(listSecrets(), null, 2))
  else if (cmd === 'rm' && name) console.log(removeSecret(name) ? '已删除' : '不存在')
  else console.log('用法：secret-store.mjs set <名> <值> | get <名> | list | rm <名>')
}
