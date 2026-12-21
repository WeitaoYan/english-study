<script setup lang="ts">
import { Ban, Check, Copy, Loader2, Plus, TicketPercent } from 'lucide-vue-next'
import { formatDateTimeCN, MEMBERSHIP_PLANS } from '@english-study/shared'

interface RedemptionCode {
  id: string
  code: string
  days: number
  note: string | null
  createdAt: string
  status: 'unused' | 'used' | 'revoked'
  usedByNickname: string | null
  usedByEmail: string | null
  usedAt: string | null
  revokedAt: string | null
}

const api = useApi()
const toast = useToast()

const codes = ref<RedemptionCode[]>([])
const loading = ref(true)
// 档位：MEMBERSHIP_PLANS 的 days，或 0 表示自定义天数。
const planDays = ref<number>(MEMBERSHIP_PLANS[0].days)
const customDays = ref('')
const count = ref(1)
const note = ref('')
const generating = ref(false)
const justCreated = ref<Array<{ code: string; days: number }>>([])
const revokingId = ref('')
const copiedKey = ref('')

const stats = computed(() => ({
  unused: codes.value.filter((item) => item.status === 'unused').length,
  used: codes.value.filter((item) => item.status === 'used').length,
  revoked: codes.value.filter((item) => item.status === 'revoked').length,
}))

const effectiveDays = computed(() => {
  if (planDays.value !== 0) return planDays.value
  const parsed = Number.parseInt(customDays.value, 10)
  return Number.isFinite(parsed) ? parsed : 0
})

function formatCode(code: string) {
  return code.replace(/(.{4})(?=.)/g, '$1-')
}

async function copyText(key: string, text: string, message: string) {
  try {
    await navigator.clipboard.writeText(text)
    copiedKey.value = key
    toast.success(message)
    setTimeout(() => {
      if (copiedKey.value === key) copiedKey.value = ''
    }, 2000)
  } catch {
    toast.error('复制失败，请手动复制')
  }
}

async function load() {
  loading.value = true
  try {
    const result = await api.get<{ data: RedemptionCode[] }>('/admin/redemption-codes')
    codes.value = result.data || []
  } catch (error) {
    toast.error(errorMessage(error, '兑换码加载失败'))
  } finally {
    loading.value = false
  }
}

async function generate() {
  if (generating.value) return
  if (!effectiveDays.value || effectiveDays.value < 1 || effectiveDays.value > 3650) {
    toast.error('请填写 1–3650 之间的天数')
    return
  }
  generating.value = true
  try {
    const result = await api.post<{ data: Array<{ id: string; code: string; days: number }> }>('/admin/redemption-codes', {
      days: effectiveDays.value,
      count: count.value,
      note: note.value.trim() || undefined,
    })
    justCreated.value = result.data || []
    note.value = ''
    toast.success(`已生成 ${justCreated.value.length} 个兑换码`)
    await load()
  } catch (error) {
    toast.error(errorMessage(error, '生成失败'))
  } finally {
    generating.value = false
  }
}

async function revoke(item: RedemptionCode) {
  if (revokingId.value) return
  revokingId.value = item.id
  try {
    await api.post(`/admin/redemption-codes/${item.id}/revoke`)
    toast.success('兑换码已作废')
    await load()
  } catch (error) {
    toast.error(errorMessage(error, '作废失败'))
  } finally {
    revokingId.value = ''
  }
}

onMounted(load)
</script>

<template>
  <div>
    <PageHeader
      eyebrow="管理端 · 兑换码"
      title="会员兑换码"
      description="生成兑换码发给家长，家长在家长端输入即可自助续会员，一个码只能用一次。提前兑换从原到期时间往后叠加，不吃亏。"
    />

    <section class="card p-5 sm:p-6">
      <div class="flex flex-wrap items-end gap-3">
        <div>
          <label class="label" for="redeem-plan">面额</label>
          <select id="redeem-plan" v-model.number="planDays" class="input w-44">
            <option v-for="plan in MEMBERSHIP_PLANS" :key="plan.key" :value="plan.days">
              {{ plan.label }} {{ plan.priceYuan }} 元（{{ plan.days }} 天）
            </option>
            <option :value="0">自定义天数</option>
          </select>
        </div>
        <div v-if="planDays === 0">
          <label class="label" for="redeem-custom-days">天数</label>
          <input
            id="redeem-custom-days"
            v-model="customDays"
            class="input w-28"
            type="number"
            min="1"
            max="3650"
            placeholder="例如 90"
          >
        </div>
        <div>
          <label class="label" for="redeem-count">生成数量</label>
          <select id="redeem-count" v-model.number="count" class="input w-28">
            <option :value="1">1 个</option>
            <option :value="5">5 个</option>
            <option :value="10">10 个</option>
            <option :value="20">20 个</option>
          </select>
        </div>
        <div class="min-w-48 flex-1">
          <label class="label" for="redeem-note">备注（可选）</label>
          <input
            id="redeem-note"
            v-model="note"
            class="input"
            type="text"
            maxlength="100"
            placeholder="例如：张妈妈年付 / 渠道 A"
          >
        </div>
        <button class="btn-primary" :disabled="generating" @click="generate">
          <Loader2 v-if="generating" :size="15" class="animate-spin" />
          <Plus v-else :size="15" />
          生成兑换码
        </button>
      </div>

      <div v-if="justCreated.length" class="mt-5 rounded-2xl border border-forest/20 bg-forest-soft/40 p-4">
        <p class="text-xs font-medium text-ink">刚生成的兑换码（发给家长即可）：</p>
        <ul class="mt-3 space-y-2">
          <li v-for="item in justCreated" :key="item.code" class="flex flex-wrap items-center gap-2">
            <span class="font-mono text-base font-semibold tracking-widest text-ink">{{ formatCode(item.code) }}</span>
            <span class="chip">{{ item.days }} 天</span>
            <button class="btn-ghost btn-sm" @click="copyText(`new-code-${item.code}`, formatCode(item.code), '兑换码已复制')">
              <Check v-if="copiedKey === `new-code-${item.code}`" :size="13" />
              <Copy v-else :size="13" />
              复制兑换码
            </button>
          </li>
        </ul>
      </div>
    </section>

    <section class="card mt-6 p-5 sm:p-6">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 class="section-title">全部兑换码</h2>
        <p class="text-[11px] text-muted">
          未使用 {{ stats.unused }} · 已使用 {{ stats.used }} · 已作废 {{ stats.revoked }}
        </p>
      </div>

      <LoadingBlock v-if="loading" :lines="5" label="正在读取兑换码" class="mt-4" />
      <p v-else-if="!codes.length" class="py-10 text-center text-xs text-muted">
        还没有兑换码，先在上面生成几个。
      </p>
      <ul v-else class="mt-4 divide-y divide-line/70">
        <li v-for="item in codes" :key="item.id" class="flex flex-wrap items-center gap-x-3 gap-y-2 py-3.5">
          <span
            class="font-mono text-sm font-semibold tracking-widest"
            :class="item.status === 'unused' ? 'text-ink' : 'text-muted line-through'"
          >{{ formatCode(item.code) }}</span>
          <span class="chip">{{ item.days }} 天</span>
          <span
            class="rounded-full px-2 py-0.5 text-[10px] font-medium"
            :class="item.status === 'unused'
              ? 'bg-forest-soft text-forest'
              : item.status === 'used'
                ? 'bg-paper text-muted'
                : 'bg-danger-soft text-danger'"
          >{{ item.status === 'unused' ? '未使用' : item.status === 'used' ? '已使用' : '已作废' }}</span>
          <span v-if="item.note" class="text-xs text-muted">{{ item.note }}</span>
          <span class="text-[11px] text-muted">
            {{ formatDateTimeCN(item.createdAt) }} 生成
            <template v-if="item.status === 'used'">
              · {{ item.usedByNickname || '家长' }}<template v-if="item.usedByEmail">（{{ item.usedByEmail }}）</template>
              {{ formatDateTimeCN(item.usedAt) }} 兑换
            </template>
            <template v-else-if="item.status === 'revoked'">
              · {{ formatDateTimeCN(item.revokedAt) }} 作废
            </template>
          </span>
          <span v-if="item.status === 'unused'" class="ml-auto flex items-center gap-1.5">
            <button class="btn-ghost btn-sm" @click="copyText(`code-${item.id}`, formatCode(item.code), '兑换码已复制')">
              <Check v-if="copiedKey === `code-${item.id}`" :size="13" />
              <Copy v-else :size="13" />
              兑换码
            </button>
            <button class="btn-ghost btn-sm !text-danger" :disabled="revokingId === item.id" @click="revoke(item)">
              <Loader2 v-if="revokingId === item.id" :size="13" class="animate-spin" />
              <Ban v-else :size="13" />
              作废
            </button>
          </span>
        </li>
      </ul>

      <p class="mt-4 flex items-center gap-1.5 text-[11px] text-muted">
        <TicketPercent :size="12" />
        兑换码不设过期时间；发错了人或不想再用了，在这里作废即可，已兑换的会员不受影响。
      </p>
    </section>
  </div>
</template>
