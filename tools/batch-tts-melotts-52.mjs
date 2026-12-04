// 用 Oracle MeloTTS 补生成 52 个失败的短语/句子词音频，进待审核。
// 用法：MELO_TTS_TOKEN=<token> node tools/batch-tts-melotts-52.mjs [--limit N]
// 行为：读 tools/tts-pending-words.json + tools/tts-batch-progress.json，
// 对出 52 个失败词，逐个调 https://melotts.ikber.cc/tts（EN / EN-US / speed 0.8）
// 生成 WAV，上传到 R2 audio/<wordId>.mp3（content-type audio/wav），
// 再插 word_audio 行（status='pending'，source='ai-tts-melotts'），等管理员逐个听审。
// 不改任何已通过/待审行，不审音频。进度记 tools/tts-melotts-52-progress.json，断点续跑。
// 注意：拼写里的 "..." 占位符替换为空格再读，避免 TTS 读出 dot dot dot。
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const execFileAsync = promisify(execFile)
const API_DIR = '/home/hatch/workspace/english-study/apps/api'
const WRANGLER = '/home/hatch/workspace/tools/run_wrangler_cf.py'
const CF_IKBER = '/home/hatch/workspace/custom-connectors/custom.cloudflare-ikber/bin/cf-ikber.py'
const CF_ACCOUNT = '8a70bed943ef19f9a7c83f5c6088d718'
const D1_ID = 'c125b631-7ef8-4701-a3f4-c8d62f2fa8d1'
const BUCKET = 'english-study-images'
const WORDS_FILE = '/home/hatch/workspace/english-study/tools/tts-pending-words.json'
const OLD_PROGRESS_FILE = '/home/hatch/workspace/english-study/tools/tts-batch-progress.json'
const PROGRESS_FILE = '/home/hatch/workspace/english-study/tools/tts-melotts-52-progress.json'
const TMP_DIR = '/home/hatch/workspace/tts-batch-tmp'
const MELOTTS_URL = 'https://melotts.ikber.cc/tts'
const TOKEN = process.env.MELO_TTS_TOKEN || ''

const args = {}
{
  const tokens = process.argv.slice(2)
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token.startsWith('--')) continue
    const [rawK, v] = token.replace(/^--/, '').split('=')
    const k = rawK.replace(/-([a-z])/g, (_, c) => c.toUpperCase())
    if (v !== undefined) args[k] = v
    else if (tokens[i + 1] && !tokens[i + 1].startsWith('--')) args[k] = tokens[++i]
    else args[k] = true
  }
}
const LIMIT = Number(args.limit || 1000000)

function loadProgress() {
  try {
    return JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8'))
  } catch {
    return { done: {}, failed: {} }
  }
}
function saveProgress(p) {
  fs.writeFileSync(PROGRESS_FILE, JSON.stringify(p, null, 2) + '\n')
}
function ttsText(spelling) {
  return spelling.replace(/\s*\.\.\.\s*/g, ' ').replace(/\s+/g, ' ').trim()
}
function sqlQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'"
}

async function genAudio(text) {
  const res = await fetch(MELOTTS_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + TOKEN,
    },
    body: JSON.stringify({ text, language: 'EN', speaker: 'EN-US', speed: 0.8 }),
    signal: AbortSignal.timeout(120000),
  })
  if (!res.ok) throw new Error(`melotts HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length < 1000) throw new Error('wav too small: ' + buf.length)
  if (buf.subarray(0, 4).toString('ascii') !== 'RIFF') throw new Error('not a RIFF wav')
  return buf
}

function runWrangler(wargs) {
  return execFileAsync('python3', [WRANGLER, API_DIR, ...wargs], { maxBuffer: 64 * 1024 * 1024 })
}

async function d1(sql) {
  const { stdout } = await execFileAsync('python3', [CF_IKBER, 'd1-query', CF_ACCOUNT, D1_ID, sql], { maxBuffer: 64 * 1024 * 1024 })
  const r = JSON.parse(stdout)
  if (!r.success) throw new Error('d1 failed: ' + stdout.slice(0, 300))
  return r
}

async function main() {
  if (!TOKEN) throw new Error('MELO_TTS_TOKEN is required')
  fs.mkdirSync(TMP_DIR, { recursive: true })
  const words = JSON.parse(fs.readFileSync(WORDS_FILE, 'utf8'))
  const old = JSON.parse(fs.readFileSync(OLD_PROGRESS_FILE, 'utf8'))
  const progress = loadProgress()
  const todo = words
    .filter((w) => !old.done[w.id])
    .filter((w) => !progress.done[w.id] && !progress.failed[w.id])
  console.log(JSON.stringify({ total: words.length, oldDone: Object.keys(old.done).length, alreadyDone: Object.keys(progress.done).length, alreadyFailed: Object.keys(progress.failed).length, todo: todo.length }))
  const batch = todo.slice(0, LIMIT)
  let ok = 0
  let fail = 0
  for (const w of batch) {
    const text = ttsText(w.spelling)
    try {
      const wav = await genAudio(text)
      const outFile = path.join(TMP_DIR, `${w.id}.wav`)
      fs.writeFileSync(outFile, wav)
      await runWrangler(['r2', 'object', 'put', `${BUCKET}/audio/${w.id}.mp3`, '--file', outFile, '--content-type', 'audio/wav', '--remote'])
      const rowId = 'wa_' + crypto.randomUUID()
      const audioUrl = `https://api.english.ikber.cc/api/audio/${w.id}?v=1`
      const createdAt = new Date().toISOString()
      const sql = `INSERT INTO word_audio (id, word_id, audio_url, pronunciation_type, source, status, created_at) VALUES (${sqlQuote(rowId)}, ${sqlQuote(w.id)}, ${sqlQuote(audioUrl)}, 'us', 'ai-tts-melotts', 'pending', ${sqlQuote(createdAt)})`
      const r = await d1(sql)
      const changes = r.result?.[0]?.meta?.changes
      if (changes !== 1) throw new Error('d1 insert changes != 1: ' + JSON.stringify(r.result?.[0]?.meta))
      progress.done[w.id] = { spelling: w.spelling, bytes: wav.length, rowId, at: createdAt }
      ok++
      console.log(`OK ${w.spelling} (${wav.length} bytes)`)
    } catch (e) {
      fail++
      progress.failed[w.id] = { spelling: w.spelling, error: String(e?.message || e), at: new Date().toISOString() }
      console.log(`FAIL ${w.spelling}: ${e?.message || e}`)
    }
    saveProgress(progress)
  }
  console.log(JSON.stringify({ done: true, processed: batch.length, ok, fail, totalDone: Object.keys(progress.done).length, totalFailed: Object.keys(progress.failed).length }))
}
main().catch((e) => { console.error(e); process.exit(1) })
