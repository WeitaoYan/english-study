<script setup lang="ts">
import { Check, Flag, Loader2, X } from 'lucide-vue-next'
import { formatDateTimeCN, type QuestionErrorReport } from '@english-study/shared'

const api = useApi()
const toast = useToast()

const reports = ref<QuestionErrorReport[]>([])
const loading = ref(true)
const reviewingId = ref('')

const stats = computed(() => ({
  pending: reports.value.filter((item) => item.status === 'pending').length,
  confirmed: reports.value.filter((item) => item.status === 'confirmed').length,
  rejected: reports.value.filter((item) => item.status === 'rejected').length,
}))

async function load() {
  loading.value = true
  try {
    const result = await api.get<{ data: QuestionErrorReport[] }>('/admin/question-error-reports')
    reports.value = result.data || []
  } catch (error) {
    toast.error(errorMessage(error, '纠错列表加载失败'))
  } finally {
    loading.value = false
  }
}

async function review(item: QuestionErrorReport, action: 'confirm' | 'reject') {
  if (reviewingId.value) return
  reviewingId.value = item.id
  try {
    const result = await api.post<{ rewardDays?: number }>(`/admin/question-error-reports/${item.id}/${action}`)
    toast.success(action === 'confirm'
      ? `已确认，奖励一个月会员已发放到报告人家庭`
      : '已驳回，不发奖励')
    void result
    await load()
  } catch (error) {
    toast.error(errorMessage(error, '审核失败'))
    await load()
  } finally {
    reviewingId.value = ''
  }
}

onMounted(load)
</script>

<template>
  <div>
    <PageHeader
      eyebrow="管理端 · 题目纠错"
      title="题目纠错审核"
      description="家长在近期答题里提交的题目错误。确认后自动给报告人家庭发放一个月会员（+30 天，记「题目纠错奖励」流水）；驳回不发奖。每条答题记录只能提交一次，重复确认不会重复发奖。"
    />

    <section class="card p-5 sm:p-6">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 class="section-title">纠错报告</h2>
        <p class="text-[11px] text-muted">
          待审核 {{ stats.pending }} · 已确认 {{ stats.confirmed }} · 已驳回 {{ stats.rejected }}
        </p>
      </div>

      <LoadingBlock v-if="loading" :lines="5" label="正在读取纠错报告" class="mt-4" />
      <p v-else-if="!reports.length" class="py-10 text-center text-xs text-muted">
        还没有家长提交题目纠错。
      </p>
      <ul v-else class="mt-4 space-y-3">
        <li
          v-for="item in reports"
          :key="item.id"
          class="rounded-2xl border px-4 py-3.5"
          :class="item.status === 'pending' ? 'border-clay/40 bg-clay-soft/40' : 'border-line/70 bg-white/50'"
        >
          <div class="flex flex-wrap items-center gap-2">
            <span
              class="rounded-full px-2 py-0.5 text-[10px] font-medium"
              :class="item.status === 'pending'
                ? 'bg-clay text-white'
                : item.status === 'confirmed'
                  ? 'bg-forest-soft text-forest'
                  : 'bg-danger-soft text-danger'"
            >{{ item.status === 'pending' ? '待审核' : item.status === 'confirmed' ? '已确认 · 奖励已发' : '已驳回' }}</span>
            <span class="text-sm font-semibold text-ink">{{ item.spelling || item.wordId }}</span>
            <span class="text-[11px] text-muted">{{ item.typeLabel }}</span>
            <span class="ml-auto text-[10px] text-muted">{{ formatDateTimeCN(item.createdAt) }} 提交</span>
          </div>

          <div class="mt-2.5 space-y-1 text-xs leading-relaxed">
            <p v-if="item.prompt"><span class="text-muted">题目：</span>{{ item.prompt }}</p>
            <p><span class="text-muted">系统正确答案：</span><span class="font-medium text-forest">{{ item.correctAnswer }}</span></p>
            <p><span class="text-muted">孩子答：</span>{{ item.userAnswer }}</p>
            <p v-if="item.note"><span class="text-muted">家长说明：</span>{{ item.note }}</p>
            <p class="text-[11px] text-muted">
              报告人 {{ item.reporterNickname || '家长' }}<template v-if="item.reporterEmail">（{{ item.reporterEmail }}）</template>
              · 孩子 {{ item.studentNickname || '—' }}
              <template v-if="item.reviewedAt"> · {{ formatDateTimeCN(item.reviewedAt) }} 审核</template>
            </p>
          </div>

          <div v-if="item.status === 'pending'" class="mt-3 flex items-center gap-2 border-t border-line/60 pt-3">
            <button class="btn-primary btn-sm" :disabled="reviewingId === item.id" @click="review(item, 'confirm')">
              <Loader2 v-if="reviewingId === item.id" :size="13" class="animate-spin" />
              <Check v-else :size="13" />
              确认有误，发一个月会员
            </button>
            <button class="btn-ghost btn-sm !text-danger" :disabled="reviewingId === item.id" @click="review(item, 'reject')">
              <X :size="13" />
              驳回
            </button>
          </div>
        </li>
      </ul>

      <p class="mt-4 flex items-center gap-1.5 text-[11px] text-muted">
        <Flag :size="12" />
        确认前请先核对题目本身；确认只发奖励，不会自动改题，改题去「题库管理」或「单词库」。
      </p>
    </section>
  </div>
</template>
