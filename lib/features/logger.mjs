/**
 * 运行日志 —— 每次生成都落一行，方便事后查「哪条通道最稳、花了多少钱、为什么失败」。
 *
 * 按天分文件：~/.dsh/image-router/logs/YYYY-MM-DD.jsonl
 * 只记必要信息，不记密钥。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const LOG_DIR = () => process.env.IMAGE_ROUTER_LOGS || join(homedir(), '.dsh', 'image-router', 'logs')

/** 记一条。失败不影响主流程。 */
export function logEvent(event) {
  try {
    const dir = LOG_DIR()
    mkdirSync(dir, { recursive: true })
    const day = new Date().toISOString().slice(0, 10)
    const record = {
      ts: new Date().toISOString(),
      ...event,
      prompt: event.prompt ? String(event.prompt).slice(0, 120) : undefined,
    }
    appendFileSync(join(dir, day + '.jsonl'), JSON.stringify(record) + '\n')
    return true
  } catch { return false }
}
