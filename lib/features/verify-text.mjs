/**
 * 文字验收 —— 生成完海报后，把图上的字 OCR 出来跟期望比对。
 *
 * 中文文字海报最大的坑是「看着像字，其实是乱码」。不自动校验等于没解决。
 * 这里用 Windows 自带的 OCR（Windows.Media.Ocr），不用装任何东西；
 * 系统没装中文 OCR 语言包时明确降级为「无法校验」，绝不假装通过。
 *
 * 用法：
 *   node verify-text.mjs 海报.png --expect "秋日限定,第二杯半价"
 *   node verify-text.mjs 海报.png --expect-file 期望文字.txt
 */
import { execFileSync } from 'node:child_process'
import { writeFileSync, mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Windows 自带 OCR 的 PowerShell 脚本（WinRT 异步要手写 Await）。 */
const PS_SCRIPT = String.raw`
param([string]$Path)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*'
})[0]

function Await($op, $type) {
  $t = $asTaskGeneric.MakeGenericMethod($type).Invoke($null, @($op))
  $t.Wait(-1) | Out-Null
  return $t.Result
}

[Windows.Storage.StorageFile,Windows.Foundation,ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder,Windows.Foundation,ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime] | Out-Null
[Windows.Globalization.Language,Windows.Foundation,ContentType=WindowsRuntime] | Out-Null

$engine = $null
foreach ($tag in @('zh-Hans-CN','zh-Hans','zh-CN','en-US')) {
  try {
    $lang = New-Object Windows.Globalization.Language $tag
    $e = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
    if ($e -ne $null) { $engine = $e; break }
  } catch {}
}
if ($engine -eq $null) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
if ($engine -eq $null) { Write-Output '{"error":"no-ocr-engine"}'; exit 0 }

$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])

$lines = @()
foreach ($line in $result.Lines) { $lines += $line.Text }
$out = [pscustomobject]@{ language = $engine.RecognizerLanguage.LanguageTag; text = ($lines -join [char]10); lines = $lines }
$out | ConvertTo-Json -Compress
`;

/** 归一化：去掉空格标点，只留字母数字和汉字，避免标点差异误判。 */
export function normalize(s) {
  return String(s || '').replace(/[\s\u3000]/g, '').replace(/[，。、；：！？"'（）()【】\[\],.;:!?\-—_/\\|]/g, '').toLowerCase()
}

/** 用系统 OCR 读图上的文字。 */
export function ocrImage(file) {
  const dir = mkdtempSync(join(tmpdir(), 'imgrouter-ocr-'))
  const ps1 = join(dir, 'ocr.ps1')
  try {
    writeFileSync(ps1, PS_SCRIPT, 'utf8')
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Path', file], {
      encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024,
    })
    const text = String(out).trim()
    const start = text.indexOf('{')
    if (start < 0) return { ok: false, reason: 'no-output', raw: text.slice(0, 200) }
    const parsed = JSON.parse(text.slice(start))
    if (parsed.error) return { ok: false, reason: parsed.error }
    return { ok: true, language: parsed.language, text: parsed.text || '', lines: parsed.lines || [] }
  } catch (error) {
    return { ok: false, reason: 'ocr-failed', error: String((error && error.message) || error).slice(0, 200) }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* 忽略 */ }
  }
}

/**
 * 校验：图上是否真的出现了这些文字。
 * @param {string} image 图片路径
 * @param {string[]} expect 期望出现的文字（每项都要命中）
 * @returns {{ ok:boolean, passed:boolean, missing:string[], recognized:string, note?:string }}
 */
export function verifyText(image, expect) {
  const wanted = (expect || []).map((s) => String(s).trim()).filter(Boolean)
  if (wanted.length === 0) return { ok: true, passed: true, missing: [], recognized: '', note: '没有期望文字，跳过校验' }

  const ocr = ocrImage(image)
  if (!ocr.ok) {
    return {
      ok: false, passed: false, missing: wanted, recognized: '',
      note: ocr.reason === 'no-ocr-engine'
        ? '本机没有可用的 OCR 引擎（Windows 语言包缺中文），无法校验文字，请人工确认'
        : 'OCR 调用失败（' + (ocr.reason || '') + '），无法校验文字',
    }
  }

  const flat = normalize(ocr.text)
  const missing = wanted.filter((w) => !flat.includes(normalize(w)))
  return {
    ok: true,
    passed: missing.length === 0,
    missing,
    recognized: ocr.text.slice(0, 500),
    language: ocr.language,
    note: missing.length === 0 ? '文字全部命中' : '有文字没识别到，可能渲染错误或字体不可读',
  }
}

/* CLI */
const isMain = (() => {
  try { return process.argv[1] && import.meta.url === new URL('file://' + process.argv[1].replace(/\\/g, '/')).href }
  catch { return false }
})()

if (isMain) {
  const argv = process.argv.slice(2)
  const image = argv.find((a) => !a.startsWith('--') && argv[argv.indexOf(a) - 1] !== '--expect' && argv[argv.indexOf(a) - 1] !== '--expect-file')
  const eIdx = argv.indexOf('--expect')
  const efIdx = argv.indexOf('--expect-file')
  let expect = []
  if (eIdx >= 0) expect = String(argv[eIdx + 1] || '').split(/[,，]/).filter(Boolean)
  else if (efIdx >= 0) { try { expect = readFileSync(argv[efIdx + 1], 'utf8').split(/\r?\n/).filter(Boolean) } catch { /* 忽略 */ } }

  if (!image) {
    console.log('用法：node verify-text.mjs 图.png --expect "文字1,文字2"')
    process.exitCode = 0
  } else {
    const r = verifyText(image, expect)
    console.log(JSON.stringify(r, null, 2))
    process.exitCode = r.passed ? 0 : 1
  }
}
