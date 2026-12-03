// 批量给待补录音的短语/句子词生成 AI 音频（TTS，语速 80），上传到 R2 待审批。
// 用法：node tools/batch-tts-pending.mjs [--limit N] [--dry-run]
// 行为：读 tools/tts-pending-words.json（285 个单元内无录音词），逐个 tts 生成 MP3，
// 上传到 R2 audio/<wordId>.mp3；不写 word_audio 表（不插行 = App 里播不出来，待管理员审批后才插行上架）。
// 进度记 tools/tts-batch-progress.json（done/failed），断点续跑。
// 注意：拼写里的 "..." 占位符替换为空格再读，避免 TTS 读出 dot dot dot。
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const execFileAsync = promisify(execFile)
const API_DIR = '/home/hatch/workspace/english-study/apps/api'
const WRANGLER = '/home/hatch/workspace/tools/run_wrangler_cf.py'
const BUCKET = 'english-study-images'
const WORDS_FILE = '/home/hatch/workspace/english-study/tools/tts-pending-words.json'
const PROGRESS_FILE = '/home/hatch/workspace/english-study/tools/tts-batch-progress.json'
const TMP_DIR = '/home/hatch/workspace/tts-batch-tmp'
const SPEED = 80
const CONCURRENCY = 3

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
const DRY_RUN = Boolean(args.dryRun)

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
  // "..." 占位符读不出来，换成空格；多余空格压掉。
  return spelling.replace(/\s*\.\.\.\s*/g, ' ').replace(/\s+/g, ' ').trim()
}
async function runTts(text, outFile) {
  // 不用 --text-stdin：Node execFile 的 input 选项不会关闭 stdin，tts 会一直等输入卡死。
  // execFile 不走 shell，argv 直接传参是安全的。
  const { stdout } = await execFileAsync('/opt/hatch/bin/tts', ['speak', '--output', outFile, '--text', text, '--language', 'en', '--speed', String(SPEED)], { maxBuffer: 64 * 1024 * 1024 })
  const r = JSON.parse(stdout)
  if (!r.ok) throw new Error('tts failed: ' + stdout)
  return r
}
function runWrangler(wargs) {
  return execFileAsync('python3', [WRANGLER, API_DIR, ...wargs], { maxBuffer: 64 * 1024 * 1024 })
}

async function main() {
  fs.mkdirSync(TMP_DIR, { recursive: true })
  const words = JSON.parse(fs.readFileSync(WORDS_FILE, 'utf8'))
  const progress = loadProgress()
  const todo = words.filter((w) => !progress.done[w.id] && !progress.failed[w.id])
  console.log(JSON.stringify({ total: words.length, alreadyDone: Object.keys(progress.done).length, alreadyFailed: Object.keys(progress.failed).length, todo: todo.length, dryRun: DRY_RUN }))
  const batch = todo.slice(0, LIMIT)
  let ok = 0
  let fail = 0
  for (let i = 0; i < batch.length; i += CONCURRENCY) {
    const chunk = batch.slice(i, i + CONCURRENCY)
    const results = await Promise.allSettled(chunk.map(async (w) => {
      const text = ttsText(w.spelling)
      const outFile = path.join(TMP_DIR, `${w.id}.mp3`)
      if (DRY_RUN) {
        console.log(`DRY ${w.spelling} -> "${text}"`)
        return
      }
      await runTts(text, outFile)
      const st = fs.statSync(outFile)
      if (st.size < 1000) throw new Error('mp3 too small: ' + st.size)
      await runWrangler(['r2', 'object', 'put', `${BUCKET}/audio/${w.id}.mp3`, '--file', outFile, '--remote'])
      progress.done[w.id] = { spelling: w.spelling, bytes: st.size, at: new Date().toISOString() }
    }))
    results.forEach((r, idx) => {
      const w = chunk[idx]
      if (r.status === 'fulfilled') {
        ok++
        if (!DRY_RUN) console.log(`OK ${w.spelling}`)
      } else {
        fail++
        progress.failed[w.id] = { spelling: w.spelling, error: String(r.reason?.message || r.reason), at: new Date().toISOString() }
        console.log(`FAIL ${w.spelling}: ${r.reason?.message || r.reason}`)
      }
    })
    if (!DRY_RUN) saveProgress(progress)
  }
  console.log(JSON.stringify({ done: true, processed: batch.length, ok, fail, totalDone: Object.keys(progress.done).length, totalFailed: Object.keys(progress.failed).length }))
}
main().catch((e) => { console.error(e); process.exit(1) })
