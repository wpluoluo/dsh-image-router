/**
 * Provider：阿里百炼 语音合成（CosyVoice / Qwen-TTS）。
 * 走 OpenAI 兼容的 /audio/speech，返回音频二进制。
 */
import { detectProvider } from '../relay-providers.mjs'

export default {
  id: 'dashscope-tts',
  label: '阿里百炼 语音合成（CosyVoice / Qwen-TTS）',
  kinds: ['audio'],
  authFields: ['baseUrl', 'apiKey'],
  remote: true,
  match({ cred, config }) {
    const provider = detectProvider(cred, config)
    const model = String(cred.model || '').toLowerCase()
    if (provider === 'dashscope' && /cosyvoice|qwen-tts|sambert|tts/.test(model)) return 95
    return 0
  },
  estimate({ duration }) {
    const secs = Math.max(1, Number(duration) || 10)
    return { cost: +(0.002 * secs).toFixed(4), detail: secs + ' 秒 × 0.002 元/秒（参考价）' }
  },
  async run(ctx) {
    const { prompt, dir, cred, writeFile, join, signal, voice, config = {} } = ctx
    let base = String(cred.baseUrl || '').replace(/\/+$/, '')
    // 百炼的 TTS 走兼容模式端点
    if (!/compatible-mode/.test(base)) base = base.replace(/\/api\/v1$/, '') + '/compatible-mode/v1'

    const voiceName = config.voice || voice || 'longxiaochun'
    const format = config.format || 'wav'
    const res = await fetch(base + '/audio/speech', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + cred.apiKey },
      body: JSON.stringify({ model: cred.model, input: prompt, voice: voiceName, response_format: format }),
      signal,
    })
    if (!res.ok) {
      const text = await res.text()
      throw new Error('百炼 TTS HTTP ' + res.status + '：' + text.slice(0, 240))
    }
    const bytes = Buffer.from(await res.arrayBuffer())
    if (bytes.length === 0) throw new Error('百炼 TTS 返回了空音频')
    const path = join(dir, 'dashscope-tts-' + Date.now() + '.' + format)
    writeFile(path, bytes)
    return { files: [{ path, bytes: bytes.length, format }], meta: { provider: 'dashscope', voice: voiceName } }
  },
}
