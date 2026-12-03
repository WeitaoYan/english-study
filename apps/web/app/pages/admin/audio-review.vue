<script setup lang="ts">
import {
  Check,
  Loader2,
  ShieldCheck,
  Volume2,
  X,
} from 'lucide-vue-next'
import { formatDateTimeCN } from '@english-study/shared'

interface AudioRow {
  id: string
  wordId: string
  spelling: string
  chineseDef: string
  phonetic: string | null
  audioUrl: string
  reviewUrl: string
  pronunciationType: string
  source: string | null
  status: 'pending' | 'approved' | 'rejected'
  reviewNote: string | null
  createdAt: string
  reviewedAt: string | null
}

type TabKey = 'pending' | 'approved' | 'rejected'

const api = useApi()
const toast = useToast()

const activeTab = ref<TabKey>('pending')
const audios = ref<AudioRow[]>([])
const loading = ref(true)

const reviewOpen = ref(false)
const reviewTarget = ref<AudioRow | null>(null)
const reviewStatus = ref<'approved' | 'rejected'>('approved')
const reviewNote = ref('')
const reviewing = ref(false)

const tabs: Array<{ key: TabKey; label: string }> = [
  { key: 'pending', label: '待审核' },
  { key: 'approved', label: '已通过' },
  { key: 'rejected', label: '已驳回' },
]

interface UnitOption {
  id: string
  textbookId: string
  unitNo: number
  unitName: string
  textbookName: string
  grade: string
  semester: string
}

const units = ref<UnitOption[]>([])
const selectedUnitId = ref('')
const unitsByTextbook = computed(() => {
  const groups = new Map<string, UnitOption[]>()
  for (const unit of units.value) {
    const list = groups.get(unit.textbookName) || []
    list.push(unit)
    groups.set(unit.textbookName, list)
  }
  return [...groups.entries()]
})
const selectedUnitName = computed(() => {
  const unit = units.value.find((u) => u.id === selectedUnitId.value)
  return unit ? `${unit.textbookName} · Unit ${unit.unitNo} ${unit.unitName}` : '全部单元'
})

async function loadUnits() {
  try {
    const result = await api.get<{ data: UnitOption[] }>('/admin/units')
    units.value = result.data
  } catch {
    // 单元筛选加载失败不阻塞列表
  }
}

const selectedIds = ref<string[]>([])
const allSelected = computed(() => audios.value.length > 0 && audios.value.every((row) => selectedIds.value.includes(row.id)))

function toggleSelect(id: string) {
  const index = selectedIds.value.indexOf(id)
  if (index >= 0) selectedIds.value.splice(index, 1)
  else selectedIds.value.push(id)
}

function toggleSelectAll() {
  selectedIds.value = allSelected.value ? [] : audios.value.map((row) => row.id)
}

function clearSelection() {
  selectedIds.value = []
}

async function load() {
  loading.value = true
  selectedIds.value = []
  try {
    const query: Record<string, string> = { status: activeTab.value }
    if (selectedUnitId.value) query.unitId = selectedUnitId.value
    const result = await api.get<{ data: AudioRow[] }>('/admin/audio/pending', { query })
    audios.value = result.data
  } catch (error) {
    toast.error(errorMessage(error, '音频列表加载失败'))
  } finally {
    loading.value = false
  }
}

async function changeTab(tab: TabKey) {
  activeTab.value = tab
  await load()
}

function audioSrc(row: AudioRow) {
  return row.status === 'pending' ? row.reviewUrl : row.audioUrl
}

function sourceLabel(source: string | null) {
  if (source === 'ai-tts') return 'AI 生成'
  if (source === 'dictionary') return '词典'
  if (source === 'wiktionary') return 'Wiktionary'
  if (source === 'lingua-libre') return 'Lingua Libre'
  return source || '未知来源'
}

function askReview(row: AudioRow, status: 'approved' | 'rejected') {
  reviewTarget.value = row
  reviewStatus.value = status
  reviewNote.value = row.reviewNote || ''
  reviewOpen.value = true
}

async function submitReview() {
  if (!reviewTarget.value || reviewing.value) return
  reviewing.value = true
  try {
    await api.patch(`/admin/audio/${reviewTarget.value.id}`, {
      status: reviewStatus.value,
      note: reviewNote.value.trim() || undefined,
    })
    toast.success(reviewStatus.value === 'approved' ? '音频已通过审核' : '音频已驳回')
    reviewOpen.value = false
    reviewTarget.value = null
    await load()
  } catch (error) {
    toast.error(errorMessage(error, '审核失败'))
  } finally {
    reviewing.value = false
  }
}

const batchOpen = ref(false)
const batchStatus = ref<'approved' | 'rejected'>('approved')
const batchNote = ref('')
const batching = ref(false)
const batchIds = ref<string[]>([])

function askBatch(status: 'approved' | 'rejected', ids?: string[]) {
  batchStatus.value = status
  batchIds.value = ids && ids.length ? [...ids] : audios.value.map((row) => row.id)
  batchNote.value = ''
  batchOpen.value = true
}

async function submitBatch() {
  if (batching.value || !batchIds.value.length) return
  batching.value = true
  try {
    const result = await api.post<{ updated?: number; words?: number }>('/admin/audio/batch-review', {
      ids: batchIds.value,
      status: batchStatus.value,
      note: batchNote.value.trim() || undefined,
    })
    const count = result.updated ?? batchIds.value.length
    toast.success(batchStatus.value === 'approved' ? `已通过 ${count} 条音频` : `已驳回 ${count} 条音频`)
    batchOpen.value = false
    selectedIds.value = []
    await load()
  } catch (error) {
    toast.error(errorMessage(error, '批量审核失败'))
  } finally {
    batching.value = false
  }
}

onMounted(() => {
  loadUnits()
  load()
})
</script>

<template>
  <div>
    <PageHeader
      eyebrow="管理端 · 音频管理"
      title="AI 音频审核"
      description="AI 生成的录音先进待审核，通过后才会用于听音题与播放。真人录音不受影响，直接可用。"
    />

    <div class="flex flex-wrap items-center gap-1 rounded-xl border border-line bg-cream/60 p-1">
      <button
        v-for="tab in tabs"
        :key="tab.key"
        class="flex-1 whitespace-nowrap rounded-lg px-3 py-2 text-xs transition"
        :class="activeTab === tab.key ? 'bg-white font-medium text-ink shadow-sm' : 'text-muted hover:text-ink'"
        @click="changeTab(tab.key)"
      >
        {{ tab.label }}
      </button>
    </div>

    <LoadingBlock v-if="loading" :lines="6" label="正在读取音频" />

    <template v-else>
      <div class="mt-4 flex items-end justify-between">
        <div>
          <p class="eyebrow">
            {{ activeTab === 'pending' ? '待审核' : activeTab === 'approved' ? '已通过' : '已驳回' }}
          </p>
          <h2 class="mt-1 section-title">
            {{ activeTab === 'pending' ? '逐个试听，确认发音正确再通过' : activeTab === 'approved' ? '当前可用于听音题' : '可重新生成或再次通过' }}
          </h2>
        </div>
        <span class="text-[11px] text-muted">{{ audios.length }} 条</span>
      </div>

      <div class="mt-3 flex flex-wrap items-center gap-2">
        <div class="w-full sm:w-72">
          <select v-model="selectedUnitId" class="input" @change="load()">
            <option value="">全部单元</option>
            <optgroup v-for="[textbookName, textbookUnits] in unitsByTextbook" :key="textbookName" :label="textbookName">
              <option v-for="unit in textbookUnits" :key="unit.id" :value="unit.id">
                Unit {{ unit.unitNo }} {{ unit.unitName }}
              </option>
            </optgroup>
          </select>
        </div>
        <template v-if="activeTab === 'pending' && audios.length">
          <label class="inline-flex cursor-pointer items-center gap-1.5 text-xs text-ink-soft">
            <input type="checkbox" :checked="allSelected" class="size-4 accent-forest" @change="toggleSelectAll">
            全选
          </label>
          <button class="btn-primary btn-sm" @click="askBatch('approved')">
            <Check :size="13" />
            全部通过（{{ audios.length }} 条）
          </button>
          <button class="btn-danger btn-sm" @click="askBatch('rejected')">
            <X :size="13" />
            全部驳回（{{ audios.length }} 条）
          </button>
        </template>
      </div>

      <div v-if="audios.length" class="mt-4 space-y-3">
        <article v-for="row in audios" :key="row.id" class="card p-4">
          <div class="flex flex-wrap items-start gap-3">
            <label v-if="activeTab === 'pending'" class="mt-1 flex cursor-pointer items-center rounded-lg bg-white/90 p-1.5 shadow-sm">
              <input type="checkbox" :checked="selectedIds.includes(row.id)" class="size-4 accent-forest" @change="toggleSelect(row.id)">
            </label>
            <span class="grid size-11 shrink-0 place-items-center rounded-xl border border-line bg-paper text-muted">
              <Volume2 :size="17" />
            </span>
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <p class="text-sm font-medium text-ink">{{ row.spelling }}</p>
                <span
                  class="chip !py-0.5"
                  :class="row.status === 'approved' ? 'chip-forest' : row.status === 'pending' ? 'chip-clay' : 'chip-danger'"
                >
                  {{ row.status === 'approved' ? '已通过' : row.status === 'pending' ? '待审核' : '已驳回' }}
                </span>
                <span class="chip !py-0.5">{{ sourceLabel(row.source) }}</span>
              </div>
              <p class="mt-0.5 truncate text-[10px] text-muted">{{ row.chineseDef }}<template v-if="row.phonetic"> · {{ row.phonetic }}</template></p>
              <audio controls preload="none" :src="audioSrc(row)" class="mt-2 h-8 w-full max-w-xs" />
              <p class="mt-1.5 text-[9px] text-muted">生成于 {{ formatDateTimeCN(row.createdAt) }}<template v-if="row.reviewedAt"> · 审核于 {{ formatDateTimeCN(row.reviewedAt) }}</template></p>
              <p v-if="row.reviewNote" class="mt-1.5 rounded-lg bg-paper px-2.5 py-1.5 text-[10px] text-muted">
                {{ row.reviewNote }}
              </p>
            </div>
            <div class="flex shrink-0 items-center gap-1.5">
              <button
                v-if="row.status !== 'approved'"
                class="btn-primary btn-sm"
                @click="askReview(row, 'approved')"
              >
                <Check :size="13" />
                通过
              </button>
              <button
                v-if="row.status !== 'rejected'"
                class="btn-danger btn-sm"
                @click="askReview(row, 'rejected')"
              >
                <X :size="13" />
                驳回
              </button>
            </div>
          </div>
        </article>
      </div>
      <EmptyState
        v-else
        :title="activeTab === 'pending' ? '没有待审核音频' : '这个分类还没有音频'"
        description="批量生成 AI 音频后会自动进入待审核列表。"
        compact
      >
        <template #icon><ShieldCheck :size="18" /></template>
      </EmptyState>
    </template>

    <div v-if="activeTab === 'pending' && selectedIds.length" class="fixed bottom-24 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full border border-line bg-white px-3 py-2 shadow-lg lg:bottom-5">
      <span class="whitespace-nowrap pl-1 text-xs font-medium text-ink">已选 {{ selectedIds.length }} 条</span>
      <button class="btn-primary btn-sm" @click="askBatch('approved', selectedIds)">
        通过选中
      </button>
      <button class="btn-danger btn-sm" @click="askBatch('rejected', selectedIds)">
        驳回选中
      </button>
      <button class="btn-ghost btn-sm" @click="clearSelection">
        取消
      </button>
    </div>

    <Modal
      :open="reviewOpen"
      :title="reviewStatus === 'approved' ? '通过音频审核' : '驳回音频'"
      :description="reviewStatus === 'approved' ? '通过后该录音会用于听音题与播放。' : '驳回后不会用于出题，可备注原因方便后续处理。'"
      @close="reviewOpen = false"
    >
      <div v-if="reviewTarget" class="space-y-4">
        <div class="flex items-center gap-3 rounded-xl border border-line bg-paper/70 px-3.5 py-3">
          <span class="grid size-12 shrink-0 place-items-center rounded-xl border border-line bg-white text-muted">
            <Volume2 :size="17" />
          </span>
          <div class="min-w-0 flex-1">
            <p class="text-sm font-medium text-ink">{{ reviewTarget.spelling }}</p>
            <p class="text-[10px] text-muted">{{ reviewTarget.chineseDef }}</p>
            <audio controls preload="none" :src="audioSrc(reviewTarget)" class="mt-2 h-8 w-full" />
          </div>
        </div>
        <div>
          <label class="label" for="audio-review-note">审核备注（可选）</label>
          <textarea id="audio-review-note" v-model="reviewNote" class="input min-h-[88px] resize-y" maxlength="300" placeholder="例如：发音清晰，与拼写匹配" />
        </div>
      </div>
      <template #footer>
        <button class="btn-secondary" @click="reviewOpen = false">取消</button>
        <button :class="reviewStatus === 'approved' ? 'btn-primary' : 'btn-danger'" :disabled="reviewing" @click="submitReview">
          <Loader2 v-if="reviewing" :size="15" class="animate-spin" />
          {{ reviewStatus === 'approved' ? '确认通过' : '确认驳回' }}
        </button>
      </template>
    </Modal>

    <Modal
      :open="batchOpen"
      :title="batchStatus === 'approved' ? '批量通过音频' : '批量驳回音频'"
      :description="batchStatus === 'approved' ? '通过后这些录音会用于听音题与播放。' : '驳回后这些录音不会用于出题。'"
      @close="batchOpen = false"
    >
      <div class="space-y-4">
        <p class="text-sm leading-relaxed text-ink">
          将{{ batchStatus === 'approved' ? '通过' : '驳回' }}「{{ selectedUnitName }}」的
          <span class="font-medium">{{ batchIds.length }}</span> 条待审核音频。
        </p>
        <div>
          <label class="label" for="audio-batch-note">审核备注（可选）</label>
          <textarea id="audio-batch-note" v-model="batchNote" class="input min-h-[88px] resize-y" maxlength="300" placeholder="例如：本单元音频已核对" />
        </div>
      </div>
      <template #footer>
        <button class="btn-secondary" @click="batchOpen = false">取消</button>
        <button :class="batchStatus === 'approved' ? 'btn-primary' : 'btn-danger'" :disabled="batching" @click="submitBatch">
          <Loader2 v-if="batching" :size="15" class="animate-spin" />
          确认{{ batchStatus === 'approved' ? '通过' : '驳回' }}
        </button>
      </template>
    </Modal>
  </div>
</template>
