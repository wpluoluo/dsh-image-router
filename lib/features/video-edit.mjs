#!/usr/bin/env node
/**
 * 视频后期 —— 拼接、转场、字幕、配乐、改比例。走本机 ffmpeg，零额外依赖。
 *
 * 为什么单独一个工具：生成是一次性的，后期是反复调的。
 * 用户拿到 3 段 8 秒素材之后，真正花时间的是把它们接起来、配字幕、压 BGM。
 *
 * 用法：
 *   node video-edit.mjs concat a.mp4 b.mp4 c.mp4 -o out.mp4
 *   node video-edit.mjs concat a.mp4 b.mp4 -o out.mp4 --transition fade --duration 0.6
 *   node video-edit.mjs subtitle in.mp4 subs.srt -o out.mp4
 *   node video-edit.mjs bgm in.mp4 music.mp3 -o out.mp4 --volume 0.35
 *   node video-edit.mjs resize in.mp4 1080x1920 -o out.mp4
 *   node video-edit.mjs audio in.mp4 -o out.mp3
 *   node video-edit.mjs probe in.mp4
 */
import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 统一调用 ffmpeg，失败时把最后几行错误抛出来（默认的报错太长没用）。 */
function ffmpeg(args, label = 'ffmpeg') {
  try {
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
      encoding: 'utf8', timeout: 30 * 60 * 1000, maxBuffer: 32 * 1024 * 1024,
    })
  } catch (error) {
    const tail = String((error && error.stderr) || error).split('\n').filter(Boolean).slice(-4).join(' / ')
    throw new Error(label + ' 失败：' + tail.slice(0, 400))
  }
}

function ffprobe(file) {
  try {
    const out = execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file], {
      encoding: 'utf8', timeout: 60000,
    })
    return JSON.parse(out)
  } catch (error) {
    throw new Error('ffprobe 读不到 ' + file + '：' + String((error && error.message) || error).slice(0, 200))
  }
}

/** 读时长与分辨率，给拼接/转场算参数用。 */
export function probeVideo(file) {
  const info = ffprobe(file)
  const v = (info.streams || []).find((s) => s.codec_type === 'video')
  const a = (info.streams || []).find((s) => s.codec_type === 'audio')
  return {
    file,
    durationSec: Number((info.format && info.format.duration) || (v && v.duration) || 0),
    size: v ? { w: v.width, h: v.height } : null,
    fps: v ? v.r_frame_rate : null,
    hasAudio: Boolean(a),
    videoCodec: v ? v.codec_name : null,
  }
}

/** 拼接。无转场用 concat 协议（最快）；有转场用 xfade 滤镜链。 */
export function concatVideos(files, out, { transition, duration = 0.5 } = {}) {
  for (const f of files) if (!existsSync(f)) throw new Error('找不到素材：' + f)
  if (files.length === 1) {
    ffmpeg(['-i', files[0], '-c', 'copy', out], '复制')
    return { out, mode: 'copy' }
  }

  if (!transition) {
    const dir = mkdtempSync(join(tmpdir(), 'imgrouter-concat-'))
    try {
      const list = join(dir, 'list.txt')
      writeFileSync(list, files.map((f) => "file '" + f.replace(/'/g, "'\\''") + "'").join('\n'))
      ffmpeg(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', out], '拼接')
      return { out, mode: 'concat-copy' }
    } finally { try { rmSync(dir, { recursive: true, force: true }) } catch { /* 忽略 */ } }
  }

  // 转场：xfade 只管画面，音频要单独 acrossfade，否则成片会静音
  const infos = files.map(probeVideo)
  const inputs = files.flatMap((f) => ['-i', f])
  const allHaveAudio = infos.every((i) => i.hasAudio)
  let vfilter = ''
  let acc = infos[0].durationSec
  for (let i = 1; i < files.length; i++) {
    const offset = Math.max(0, acc - duration)
    const prev = i === 1 ? '[0:v]' : '[v' + (i - 1) + ']'
    vfilter += prev + '[' + i + ':v]xfade=transition=' + transition + ':duration=' + duration + ':offset=' + offset.toFixed(3) + '[v' + i + '];'
    acc = offset + infos[i].durationSec
  }
  vfilter = vfilter.replace(/;$/, '')

  if (allHaveAudio && files.length > 1) {
    // 音频同样做交叉淡化，长度对齐视频
    let afilter = ''
    for (let i = 1; i < files.length; i++) {
      const prev = i === 1 ? '[0:a]' : '[a' + (i - 1) + ']'
      afilter += prev + '[' + i + ':a]acrossfade=d=' + duration + ':c1=tri:c2=tri[a' + i + '];'
    }
    afilter = afilter.replace(/;$/, '')
    const aLast = '[a' + (files.length - 1) + ']'
    const vLast = '[v' + (files.length - 1) + ']'
    ffmpeg([...inputs, '-filter_complex', vfilter + ';' + afilter,
      '-map', vLast, '-map', aLast, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', out], '转场拼接')
    return { out, mode: 'xfade:' + transition, audio: 'acrossfade' }
  }

  const last = '[v' + (files.length - 1) + ']'
  ffmpeg([...inputs, '-filter_complex', vfilter, '-map', last, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', out], '转场拼接')
  return { out, mode: 'xfade:' + transition, audio: 'none' }
}

/** 烧字幕（字幕文件用 SRTP/SRT 都行，路径里的特殊字符会被转义）。 */
export function burnSubtitles(input, srt, out, { fontSize = 24 } = {}) {
  if (!existsSync(input)) throw new Error('找不到视频：' + input)
  if (!existsSync(srt)) throw new Error('找不到字幕：' + srt)
  const esc = srt.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'")
  ffmpeg(['-i', input, '-vf', "subtitles='" + esc + "':force_style='FontSize=" + fontSize + "'", '-c:a', 'copy', out], '烧字幕')
  return { out, srt }
}

/** 配 BGM：原声压低 + 背景音乐混合；原片没音轨时直接铺。 */
export function addBgm(input, music, out, { volume = 0.3, keepOriginal = true } = {}) {
  if (!existsSync(input)) throw new Error('找不到视频：' + input)
  if (!existsSync(music)) throw new Error('找不到音乐：' + music)
  const info = probeVideo(input)
  if (keepOriginal && info.hasAudio) {
    ffmpeg([
      '-i', input, '-i', music,
      '-filter_complex', '[0:a]volume=0.8[a1];[1:a]volume=' + volume + '[a2];[a1][a2]amix=inputs=2:duration=first:dropout_transition=2[a]',
      '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-shortest', out,
    ], '混合 BGM')
  } else {
    ffmpeg(['-i', input, '-i', music, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-shortest', out], '铺 BGM')
  }
  return { out, music, volume }
}

/** 改尺寸/比例（等比裁切填满，不留黑边）。 */
export function resizeVideo(input, size, out) {
  const m = String(size).match(/^(\d{2,5})x(\d{2,5})$/)
  if (!m) throw new Error('尺寸格式应为 1080x1920，收到：' + size)
  const [, w, h] = m
  ffmpeg([
    '-i', input,
    '-vf', 'scale=' + w + ':' + h + ':force_original_aspect_ratio=increase,crop=' + w + ':' + h,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'copy', out,
  ], '改尺寸')
  return { out, size: w + 'x' + h }
}

/** 抽音轨。 */
export function extractAudio(input, out) {
  ffmpeg(['-i', input, '-vn', '-c:a', 'copy', out], '抽音轨')
  return { out }
}

/* ---------------- CLI ---------------- */
const isMain = (() => {
  try { return process.argv[1] && import.meta.url === new URL('file://' + process.argv[1].replace(/\\/g, '/')).href }
  catch { return false }
})()

if (isMain) {
  const argv = process.argv.slice(2)
  const cmd = argv[0]
  const oIdx = argv.indexOf('-o')
  const out = oIdx >= 0 ? argv[oIdx + 1] : null
  const positional = argv.slice(1).filter((x, i) => !x.startsWith('-') && (oIdx < 0 || (i + 1 !== oIdx && i + 1 !== oIdx + 1)))
  const opt = (name, fallback) => {
    const i = argv.indexOf('--' + name)
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('-') ? argv[i + 1] : fallback
  }

  try {
    if (!cmd || cmd === 'help') {
      console.log('视频后期工具：')
      console.log('  concat a.mp4 b.mp4 -o out.mp4 [--transition fade --duration 0.6]')
      console.log('  subtitle in.mp4 subs.srt -o out.mp4 [--font-size 24]')
      console.log('  bgm in.mp4 music.mp3 -o out.mp4 [--volume 0.3]')
      console.log('  resize in.mp4 1080x1920 -o out.mp4')
      console.log('  audio in.mp4 -o out.mp3')
      console.log('  probe in.mp4')
      process.exitCode = 0
    } else if (cmd === 'concat') {
      const files = positional.filter((f) => /\.(mp4|mov|webm|mkv)$/i.test(f))
      if (files.length < 1 || !out) throw new Error('用法：concat a.mp4 b.mp4 -o out.mp4')
      console.log(JSON.stringify(concatVideos(files, out, { transition: opt('transition'), duration: Number(opt('duration', 0.5)) })))
    } else if (cmd === 'subtitle') {
      const [input, srt] = positional
      if (!input || !srt || !out) throw new Error('用法：subtitle in.mp4 subs.srt -o out.mp4')
      console.log(JSON.stringify(burnSubtitles(input, srt, out, { fontSize: Number(opt('font-size', 24)) })))
    } else if (cmd === 'bgm') {
      const [input, music] = positional
      if (!input || !music || !out) throw new Error('用法：bgm in.mp4 music.mp3 -o out.mp4')
      console.log(JSON.stringify(addBgm(input, music, out, { volume: Number(opt('volume', 0.3)) })))
    } else if (cmd === 'resize') {
      const [input, size] = positional
      if (!input || !size || !out) throw new Error('用法：resize in.mp4 1080x1920 -o out.mp4')
      console.log(JSON.stringify(resizeVideo(input, size, out)))
    } else if (cmd === 'audio') {
      const [input] = positional
      if (!input || !out) throw new Error('用法：audio in.mp4 -o out.mp3')
      console.log(JSON.stringify(extractAudio(input, out)))
    } else if (cmd === 'probe') {
      console.log(JSON.stringify(probeVideo(positional[0]), null, 2))
    } else {
      throw new Error('未知命令：' + cmd)
    }
  } catch (error) {
    console.error(String((error && error.message) || error))
    process.exitCode = 1
  }
}
