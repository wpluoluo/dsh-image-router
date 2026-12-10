/**
 * Provider：火山引擎 / 豆包语音 合成。
 * 走 openspeech 的经典接口，鉴权是 Authorization: Bearer;<token>（注意是分号）。
 * 需要 appid + access_token 两样，缺一不可。
 */
export default {
  id: 'volcengine-tts',
  label: '火山引擎 语音合成（豆包语音）',
  kinds: ['audio'],
  authFields: ['appKey', 'apiKey'],
  remote: true,
  match({ cred, config }) {
    if (!/tts|voice|speech/i.test(String(cred.model || ''))) return 0
    if (/bytedance|volcengine|openspeech|volces/.test(String(cred.baseUrl || ''))) return 95
    return 0
  },
  estimate({ duration }) {
    const secs = Math.max(1, Number(duration) || 10)
    return { cost: +(0.003 * secs).toFixed(4), detail: secs + ' 秒 × 0.003 元/秒（参考价）' }
  },
  async run(ctx) {
    const { prompt, dir, cred, writeFile, join, signal, voice, config = {} } = ctx
    const appid = config.appKey || cred.accessKey
    const token = cred.apiKey
    if (!appid || !token) throw new Error('火山语音需要 appid + access_token：填 config.appKey 与 apiKey（或环境变量 VOLC_TTS_APPID / VOLC_TTS_TOKEN）')

    const base = String(cred.baseUrl || 'https://openspeech.bytedance.com/api/v1/tts').replace(/\/+$/, '')
    const body = {
      app: { appid: String(appid), token, cluster: config.cluster || 'volcano_tts' },
      user: { uid: config.uid || 'image-router' },
      audio: {
        voice_type: config.voiceType || voice || 'BV700_streaming',
        encoding: config.format || 'wav',
        speed_ratio: Number(config.speed) || 1,
      },
      request: {
        reqid: 'req-' + Date.now(),
        text: prompt,
        operation: 'query',
      },
    }

    const res = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer;' + token },
      body: JSON.stringify(body),
      signal,
    })
    const text = await res.text()
    if (!res.ok) throw new Error('火山 TTS HTTP ' + res.status + '：' + text.slice(0, 240))

    let parsed
    try { parsed = JSON.parse(text) } catch { throw new Error('火山 TTS 返回的不是 JSON：' + text.slice(0, 200)) }
    if (parsed.code && Number(parsed.code) !== 3000) {
      throw new Error('火山 TTS 失败 [' + parsed.code + '] ' + (parsed.message || '').slice(0, 160))
    }
    const b64 = parsed.data
    if (!b64) throw new Error('火山 TTS 没有返回音频数据：' + text.slice(0, 200))

    const bytes = Buffer.from(b64, 'base64')
    const format = config.format || 'wav'
    const path = join(dir, 'volc-tts-' + Date.now() + '.' + format)
    writeFile(path, bytes)
    return { files: [{ path, bytes: bytes.length, format }], meta: { provider: 'volcengine', reqid: body.request.reqid } }
  },
}
