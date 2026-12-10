#!/usr/bin/env node
/**
 * 标记解析 —— 把用户在参考图上画的圈/框/箭头，解析成可用的坐标。
 *
 * 为什么要有这一步：
 *   「在这块改一下」是出图里最常见也最容易做坏的需求。只把图丢给模型让它猜，
 *   经常改错地方或者把整张脸重画了。先把标记解析成 bbox，再把「精确位置 + 原图 + 标记图」
 *   一起交给模型，命中率会高一个档。
 *
 * 实现取向：
 *   - 主路径用 Node 内置 zlib 手写 PNG 解码（零依赖，任何机器能跑）
 *   - PNG 是隔行/16bit，或图是 JPEG/WebP 时，退回本机 Python + Pillow（有就用）
 *   - 找不到任何标记不报错，返回空数组 —— 由上层决定怎么跟用户说
 *
 * 用法：
 *   node marker-parse.mjs 图.png                    # 打印 JSON
 *   node marker-parse.mjs 图.png --color red        # 只找红色标记
 *   node marker-parse.mjs 图.png --mask out.png     # 额外输出一张 mask（黑底白框）
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { inflateSync, deflateSync } from 'node:zlib'
import { execFileSync } from 'node:child_process'

/* ------------------------------------------------------------------ *
 * PNG 解码（8bit / 非隔行）
 * ------------------------------------------------------------------ */

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function isPng(buf) {
  return buf.length > 8 && buf.subarray(0, 8).equals(PNG_SIG)
}

/** 解 PNG → { width, height, rgba: Buffer }。不支持的就抛错，让上层换路。 */
export function decodePng(buf) {
  if (!isPng(buf)) throw new Error('不是 PNG')
  let pos = 8
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0
  const idat = []
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('latin1', pos + 4, pos + 8)
    const data = buf.subarray(pos + 8, pos + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') break
    pos += 12 + len
  }
  if (bitDepth !== 8) throw new Error('只支持 8bit PNG（当前 ' + bitDepth + 'bit）')
  if (interlace !== 0) throw new Error('不支持隔行 PNG，请先另存为普通 PNG')
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0
  if (!channels) throw new Error('不支持的 PNG 颜色类型：' + colorType)

  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * channels
  const pixels = Buffer.alloc(height * stride)
  const bpp = channels
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    const cur = pixels.subarray(y * stride, (y + 1) * stride)
    const prev = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0
      const b = prev ? prev[x] : 0
      const c = (prev && x >= bpp) ? prev[x - bpp] : 0
      let v = line[x]
      if (filter === 1) v += a
      else if (filter === 2) v += b
      else if (filter === 3) v += (a + b) >> 1
      else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c)
      }
      cur[x] = v & 0xff
    }
  }

  // 统一成 RGBA，方便后面判断颜色
  const rgba = Buffer.alloc(width * height * 4)
  for (let i = 0, n = width * height; i < n; i++) {
    const s = i * channels
    const d = i * 4
    if (channels === 4) { rgba[d] = pixels[s]; rgba[d + 1] = pixels[s + 1]; rgba[d + 2] = pixels[s + 2]; rgba[d + 3] = pixels[s + 3] }
    else if (channels === 3) { rgba[d] = pixels[s]; rgba[d + 1] = pixels[s + 1]; rgba[d + 2] = pixels[s + 2]; rgba[d + 3] = 255 }
    else if (channels === 1) { rgba[d] = rgba[d + 1] = rgba[d + 2] = pixels[s]; rgba[d + 3] = 255 }
    else { rgba[d] = rgba[d + 1] = rgba[d + 2] = pixels[s]; rgba[d + 3] = pixels[s + 1] }
  }
  return { width, height, rgba }
}

/** Pillow 兜底：把 JPEG/WebP/隔行 PNG 转成 RGBA 原始数组。 */
function decodeWithPillow(path) {
  const py = [
    'import sys, json',
    'from PIL import Image',
    'im = Image.open(sys.argv[1]).convert("RGBA")',
    'w, h = im.size',
    'sys.stdout.write(json.dumps({"width": w, "height": h, "data": list(im.tobytes())}))',
  ].join('; ')
  const out = execFileSync('python', ['-c', py, path], { encoding: 'utf8', timeout: 60000, maxBuffer: 256 * 1024 * 1024 })
  const parsed = JSON.parse(out)
  return { width: parsed.width, height: parsed.height, rgba: Buffer.from(parsed.data) }
}

/** 统一入口：先试纯 Node，失败再找 Pillow。 */
export function decodeImage(path) {
  const buf = readFileSync(path)
  if (isPng(buf)) {
    try { return { ...decodePng(buf), source: 'node' } }
    catch (error) {
      try { return { ...decodeWithPillow(path), source: 'pillow', note: String(error.message) } }
      catch { throw error }
    }
  }
  return { ...decodeWithPillow(path), source: 'pillow' }
}

/* ------------------------------------------------------------------ *
 * 标记识别
 * ------------------------------------------------------------------ */

/** 把像素判成一种标记色；不是标记就返回 null。 */
export function classifyColor(r, g, b) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b)
  if (max < 120) return null                    // 太暗，不像标记
  const sat = (max - min) / max
  if (sat < 0.75) return null                    // 不够纯（照片里的红衣服会被排除）
  if (max === r && g < 90 && b < 90) return 'red'
  if (max === g && r < 90 && b < 90) return 'green'
  if (max === b && r < 90 && g < 90) return 'blue'
  if (r > 180 && g > 180 && b < 90) return 'yellow'
  if (r > 180 && b > 180 && g < 90) return 'magenta'
  if (g > 180 && b > 180 && r < 90) return 'cyan'
  return null
}

/**
 * 找标记：先按颜色筛像素，再用网格聚类把相邻点并成一块，最后算 bbox。
 * @returns {{ markers: Array, pixels: Map }}
 */
export function findMarkers(img, { color, cell = 16, minPixels = 60 } = {}) {
  const { width, height, rgba } = img
  const cells = new Map()   // "cx,cy" -> { color, n, minX, maxX, minY, maxY, pixels:Set }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      if (rgba[i + 3] < 128) continue
      const c = classifyColor(rgba[i], rgba[i + 1], rgba[i + 2])
      if (!c) continue
      if (color && c !== color) continue
      const key = Math.floor(x / cell) + ',' + Math.floor(y / cell)
      let entry = cells.get(key)
      if (!entry) { entry = { color: c, n: 0, minX: x, maxX: x, minY: y, maxY: y }; cells.set(key, entry) }
      entry.n++
      if (x < entry.minX) entry.minX = x
      if (x > entry.maxX) entry.maxX = x
      if (y < entry.minY) entry.minY = y
      if (y > entry.maxY) entry.maxY = y
    }
  }

  // 相邻网格合并成同一块（8 邻域 BFS）
  const keys = new Set(cells.keys())
  const visited = new Set()
  const groups = []
  for (const start of keys) {
    if (visited.has(start)) continue
    const group = []
    const queue = [start]
    visited.add(start)
    while (queue.length) {
      const k = queue.pop()
      group.push(k)
      const [cx, cy] = k.split(',').map(Number)
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const nk = (cx + dx) + ',' + (cy + dy)
          if (keys.has(nk) && !visited.has(nk)) { visited.add(nk); queue.push(nk) }
        }
      }
    }
    groups.push(group)
  }

  const markers = []
  for (const group of groups) {
    let n = 0, color0 = null, minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
    for (const k of group) {
      const e = cells.get(k)
      n += e.n
      color0 = color0 || e.color
      minX = Math.min(minX, e.minX); maxX = Math.max(maxX, e.maxX)
      minY = Math.min(minY, e.minY); maxY = Math.max(maxY, e.maxY)
    }
    if (n < minPixels) continue                  // 噪点，忽略
    markers.push({
      color: color0,
      bbox: { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 },
      pixels: n,
    })
  }

  markers.sort((a, b) => b.pixels - a.pixels)
  markers.forEach((m, i) => { m.index = i + 1 })
  return { markers, width, height }
}


/** 标记色 → 中文，写进提示词给模型看。 */
const COLOR_CN = { red: '红色', blue: '蓝色', green: '绿色', yellow: '黄色', magenta: '品红', cyan: '青色' }

/**
 * 把解析结果拼成给模型看的指令。
 * 双保险：模型既能看见图上的框，又有精确坐标兜底，改错地方的概率明显下降。
 */
export function buildMarkerInstruction(markers) {
  if (!markers || markers.length === 0) return ''
  const list = markers
    .map((mk, i) => (i + 1) + ') ' + (COLOR_CN[mk.color] || mk.color) + '标记，位于' + mk.where
      + '（横向 ' + Math.round(mk.bbox.x) + '-' + Math.round(mk.bbox.x + mk.bbox.w) + ' 像素，'
      + '纵向 ' + Math.round(mk.bbox.y) + '-' + Math.round(mk.bbox.y + mk.bbox.h) + ' 像素）')
    .join('；')
  return '\n\n这张参考图上画了 ' + markers.length + ' 处标记：' + list + '。'
    + '请只修改这些标记指示的区域，画面其余部分保持完全不变；'
    + '标记线条本身是辅助注记，不要出现在最终结果里。'
}

/** bbox → 人话位置（给模型和用户都能看懂）。 */
export function describeBox(box, width, height) {
  const cx = (box.x + box.w / 2) / width
  const cy = (box.y + box.h / 2) / height
  const hx = cx < 1 / 3 ? '左' : cx > 2 / 3 ? '右' : '中'
  const vy = cy < 1 / 3 ? '上' : cy > 2 / 3 ? '下' : '中'
  const where = (vy === '中' && hx === '中') ? '画面正中' : (vy + hx).replace('中', '') + '部'
  const pct = (v) => Math.round(v * 100)
  return {
    where,
    span: '横向 ' + pct(box.x / width) + '%-' + pct((box.x + box.w) / width) + '%，纵向 ' + pct(box.y / height) + '%-' + pct((box.y + box.h) / height) + '%',
    center: { x: Math.round(cx * 100), y: Math.round(cy * 100) },
  }
}

/** 生成 mask（黑底 + 白框），方便给支持 inpaint 的模型用。 */
export function buildMaskPng(img, markers) {
  const { width, height } = img
  const rgba = Buffer.alloc(width * height * 4, 0)
  for (let i = 0; i < width * height; i++) rgba[i * 4 + 3] = 255   // 黑底不透明
  for (const m of markers) {
    const { x, y, w, h } = m.bbox
    for (let yy = y; yy < y + h && yy < height; yy++) {
      for (let xx = x; xx < x + w && xx < width; xx++) {
        const i = (yy * width + xx) * 4
        rgba[i] = 255; rgba[i + 1] = 255; rgba[i + 2] = 255; rgba[i + 3] = 255
      }
    }
  }
  return encodePng(width, height, rgba)
}

/** 极简 PNG 编码（RGBA / 8bit / 无 filter），够存 mask 用。 */
export function encodePng(width, height, rgba) {
  const stride = width * 4
  const raw = Buffer.alloc(height * (stride + 1))
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const crcTable = encodePng._table || (encodePng._table = (() => {
      const t = new Int32Array(256)
      for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c }
      return t
    })())
    let crc = -1
    for (const byte of body) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
    const crcBuf = Buffer.alloc(4); crcBuf.writeUInt32BE((crc ^ -1) >>> 0)
    return Buffer.concat([len, body, crcBuf])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  return Buffer.concat([PNG_SIG, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

/* ------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------ */

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) { out._ = argv[i]; continue }
    const k = argv[i].slice(2)
    const v = argv[i + 1]
    if (v && !v.startsWith('--')) { out[k] = v; i++ } else out[k] = 'true'
  }
  return out
}

const isMain = (() => {
  try { return process.argv[1] && import.meta.url === new URL('file://' + process.argv[1].replace(/\\/g, '/')).href }
  catch { return false }
})()

if (isMain) {
  const a = parseArgs(process.argv.slice(2))
  if (!a._ || a.help === 'true') {
    console.log('用法：node marker-parse.mjs 图.png [--color red] [--mask out.png] [--json]')
    process.exitCode = 0
  } else {
    try {
      const img = decodeImage(a._)
      const { markers } = findMarkers(img, { color: a.color })
      const result = {
        image: a._,
        size: { w: img.width, h: img.height },
        decoder: img.source,
        markers: markers.map((m) => ({ ...m, ...describeBox(m.bbox, img.width, img.height) })),
        found: markers.length,
      }
      if (a.mask && a.mask !== 'true') {
        writeFileSync(a.mask, buildMaskPng(img, markers))
        result.mask = a.mask
      }
      console.log(JSON.stringify(result, null, 2))
      process.exitCode = 0
    } catch (error) {
      console.error('解析失败：' + String((error && error.message) || error))
      process.exitCode = 1
    }
  }
}
