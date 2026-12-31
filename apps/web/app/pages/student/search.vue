<script setup lang="ts">
import { ChevronDown, Search, Volume2 } from 'lucide-vue-next'
import type { Word } from '@english-study/shared'

interface WordIndexEntry { id: string; spelling: string; chineseDef: string }

const api = useApi()
const toast = useToast()
const query = ref('')
const index = ref<WordIndexEntry[]>([])
const loadingIndex = ref(true)
const expandedId = ref<string | null>(null)
const details = ref(new Map<string, Word>())
const loadingDetailId = ref<string | null>(null)

// D1 节约：词索引只拉一次，本地缓存 7 天，搜索过滤全在本地完成；
// 点开详情才按 id 查一条。词库变更不敏感，过期自动重拉。
const CACHE_KEY = 'word-index-v1'
const CACHE_TTL = 7 * 24 * 3600 * 1000

async function loadIndex() {
  loadingIndex.value = true
  try {
    const cached = localStorage.getItem(CACHE_KEY)
    if (cached) {
      const parsed = JSON.parse(cached) as { at: number; words: WordIndexEntry[] }
      if (Date.now() - parsed.at < CACHE_TTL && parsed.words?.length) {
        index.value = parsed.words
        return
      }
    }
    const data = await api.get<{ data: WordIndexEntry[] }>('/student/words/index')
    index.value = data.data
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), words: data.data }))
    } catch { /* 存储满等情况忽略，下次再拉 */ }
  } catch (error) {
    toast.error(errorMessage(error, '词库加载失败，请稍后再试'))
  } finally {
    loadingIndex.value = false
  }
}

const results = computed<WordIndexEntry[]>(() => {
  const q = query.value.trim()
  if (!q) return []
  const lower = q.toLowerCase()
  const scored: { entry: WordIndexEntry; rank: number }[] = []
  for (const entry of index.value) {
    const spelling = entry.spelling.toLowerCase()
    let rank = -1
    if (spelling === lower) rank = 0
    else if (spelling.startsWith(lower)) rank = 1
    else if (spelling.includes(lower)) rank = 2
    else if (entry.chineseDef.includes(q)) rank = 3
    if (rank >= 0) scored.push({ entry, rank })
  }
  scored.sort((a, b) =>
    a.rank - b.rank
    || a.entry.spelling.length - b.entry.spelling.length
    || a.entry.spelling.localeCompare(b.entry.spelling))
  return scored.slice(0, 30).map((item) => item.entry)
})

async function toggleDetail(entry: WordIndexEntry) {
  if (expandedId.value === entry.id) {
    expandedId.value = null
    return
  }
  expandedId.value = entry.id
  if (details.value.has(entry.id)) return
  loadingDetailId.value = entry.id
  try {
    const data = await api.get<{ data: Word }>(`/student/words/${entry.id}`)
    details.value.set(entry.id, data.data)
  } catch (error) {
    toast.error(errorMessage(error, '单词详情加载失败'))
  } finally {
    loadingDetailId.value = null
  }
}

let audioEl: HTMLAudioElement | null = null
function playAudio(word: Word) {
  if (!import.meta.client || !word.audioUrl) return
  audioEl?.pause()
  const audio = new Audio(word.audioUrl)
  audioEl = audio
  audio.play().catch(() => {})
}

onMounted(loadIndex)
</script>

<template>
  <div>
    <PageHeader
      eyebrow="学生端 · 查单词"
      title="查单词"
      description="输入英文或中文，看看释义、例句，听听发音。"
    />

    <div class="relative">
      <Search :size="18" class="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-muted" />
      <input
        v-model="query"
        type="search"
        placeholder="输入英文或中文，如 every 或 每天"
        class="input w-full !py-3.5 !pl-11 text-base"
        autocapitalize="none"
        autocomplete="off"
        autocorrect="off"
        spellcheck="false"
        autofocus
      >
    </div>

    <p v-if="loadingIndex" class="mt-6 text-center text-sm text-muted">正在加载词库…</p>
    <p v-else-if="!query.trim()" class="mt-10 text-center text-sm text-muted">
      想查哪个词？在上面输入英文或中文就可以。
    </p>
    <p v-else-if="!results.length" class="mt-10 text-center text-sm text-muted">
      没有找到「{{ query.trim() }}」，换个词试试。
    </p>

    <div v-else class="mt-4 grid gap-3">
      <section v-for="entry in results" :key="entry.id" class="card overflow-hidden">
        <button
          type="button"
          class="flex w-full items-center gap-3 px-5 py-4 text-left"
          @click="toggleDetail(entry)"
        >
          <span class="min-w-0 flex-1">
            <span class="block truncate font-display text-xl text-ink">{{ entry.spelling }}</span>
            <span class="mt-0.5 block truncate text-sm text-muted">{{ entry.chineseDef }}</span>
          </span>
          <ChevronDown
            :size="18"
            class="shrink-0 text-muted transition-transform"
            :class="expandedId === entry.id ? 'rotate-180' : ''"
          />
        </button>

        <div v-if="expandedId === entry.id" class="border-t border-line px-5 py-4">
          <p v-if="loadingDetailId === entry.id" class="text-sm text-muted">正在加载…</p>
          <template v-else-if="details.get(entry.id)">
            <div class="flex flex-wrap items-start gap-4">
              <img
                v-if="details.get(entry.id)!.imageUrl"
                :src="details.get(entry.id)!.imageUrl!"
                :alt="entry.spelling"
                class="size-28 shrink-0 rounded-2xl object-cover"
                loading="lazy"
              >
              <div class="min-w-0 flex-1">
                <p class="text-sm text-ink">
                  <span v-if="details.get(entry.id)!.pos" class="mr-2 text-muted">{{ details.get(entry.id)!.pos }}</span>
                  <span v-if="details.get(entry.id)!.phonetic" class="mr-2 font-mono text-muted">{{ details.get(entry.id)!.phonetic }}</span>
                  {{ details.get(entry.id)!.chineseDef }}
                </p>
                <p v-if="details.get(entry.id)!.englishDef" class="mt-1 text-sm text-muted">
                  {{ details.get(entry.id)!.englishDef }}
                </p>
                <button
                  v-if="details.get(entry.id)!.audioUrl"
                  type="button"
                  class="btn-primary mt-3 !px-4 !py-2 text-sm"
                  @click="playAudio(details.get(entry.id)!)"
                >
                  <Volume2 :size="16" />
                  听发音
                </button>
                <p v-else class="mt-3 text-xs text-muted">这个词暂时没有发音录音。</p>
              </div>
            </div>

            <div v-if="details.get(entry.id)!.examples.length" class="mt-4 grid gap-2">
              <p class="label">例句</p>
              <div
                v-for="(example, i) in details.get(entry.id)!.examples"
                :key="i"
                class="rounded-xl bg-cream px-4 py-3"
              >
                <p class="text-sm text-ink">{{ example.en }}</p>
                <p v-if="example.zh" class="mt-0.5 text-xs text-muted">{{ example.zh }}</p>
              </div>
            </div>
          </template>
        </div>
      </section>
    </div>
  </div>
</template>
