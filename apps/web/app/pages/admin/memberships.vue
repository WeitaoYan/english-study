<script setup lang="ts">
import { Crown, History, Loader2, Plus } from 'lucide-vue-next'
import { formatDateTimeCN } from '@english-study/shared'

interface FamilyMembership {
  familyId: string
  parentNickname: string
  parentEmail: string | null
  childrenNames: string | null
  familyCreatedAt: string
  expiresAt: string | null
  active: boolean
  daysLeft: number
}

interface MembershipGrant {
  id: string
  days: number
  note: string | null
  createdAt: string
  expiresAtAfter: string
  grantedBy: string
}

const api = useApi()
const toast = useToast()

const families = ref<FamilyMembership[]>([])
const loading = ref(true)

const extendTarget = ref<FamilyMembership | null>(null)
const extendDays = ref(30)
const customDays = ref('')
const extendNote = ref('')
const extending = ref(false)

const grantsTarget = ref<FamilyMembership | null>(null)
const grants = ref<MembershipGrant[]>([])
const grantsLoading = ref(false)

const stats = computed(() => ({
  active: families.value.filter((item) => item.active && item.daysLeft > 7).length,
  expiringSoon: families.value.filter((item) => item.active && item.daysLeft <= 7).length,
  expired: families.value.filter((item) => !item.active).length,
}))

function statusOf(item: FamilyMembership) {
  if (!item.active) return { label: '已到期', class: 'bg-danger-soft text-danger' }
  if (item.daysLeft <= 7) return { label: `剩 ${item.daysLeft} 天`, class: 'bg-clay-soft text-clay' }
  if (item.daysLeft > 3650) return { label: '长期有效', class: 'bg-forest-soft text-forest' }
  return { label: `剩 ${item.daysLeft} 天`, class: 'bg-forest-soft text-forest' }
}

const effectiveDays = computed(() => {
  if (extendDays.value !== 0) return extendDays.value
  const parsed = Number.parseInt(customDays.value, 10)
  return Number.isFinite(parsed) ? parsed : 0
})

const previewExpiry = computed(() => {
  if (!extendTarget.value || !effectiveDays.value) return ''
  const now = Date.now()
  const current = extendTarget.value.expiresAt ? Date.parse(extendTarget.value.expiresAt) : Number.NaN
  const base = effectiveDays.value >= 0
    ? Math.max(now, Number.isFinite(current) ? current : 0)
    : (Number.isFinite(current) ? current : now)
  return new Date(base + effectiveDays.value * 86400000).toISOString()
})

async function load() {
  loading.value = true
  try {
    const result = await api.get<{ data: FamilyMembership[] }>('/admin/memberships')
    families.value = result.data || []
  } catch (error) {
    toast.error(errorMessage(error, '会员列表加载失败'))
  } finally {
    loading.value = false
  }
}

function openExtend(item: FamilyMembership) {
  extendTarget.value = item
  extendDays.value = 30
  customDays.value = ''
  extendNote.value = ''
}

async function confirmExtend() {
  if (!extendTarget.value || extending.value) return
  if (!effectiveDays.value) {
    toast.error('请填写要增减的天数')
    return
  }
  extending.value = true
  try {
    await api.post(`/admin/memberships/${extendTarget.value.familyId}/extend`, {
      days: effectiveDays.value,
      note: extendNote.value.trim() || undefined,
    })
    toast.success(`已为 ${extendTarget.value.parentNickname} ${effectiveDays.value > 0 ? '延长' : '扣减'} ${Math.abs(effectiveDays.value)} 天`)
    extendTarget.value = null
    await load()
  } catch (error) {
    toast.error(errorMessage(error, '开通失败'))
  } finally {
    extending.value = false
  }
}

async function openGrants(item: FamilyMembership) {
  grantsTarget.value = item
  grants.value = []
  grantsLoading.value = true
  try {
    const result = await api.get<{ data: MembershipGrant[] }>(`/admin/memberships/${item.familyId}/grants`)
    grants.value = result.data || []
  } catch (error) {
    toast.error(errorMessage(error, '流水加载失败'))
  } finally {
    grantsLoading.value = false
  }
}

onMounted(load)
</script>

<template>
  <div>
    <PageHeader
      eyebrow="管理端 · 会员管理"
      title="家庭会员"
      description="会员按家庭开通，一个家长付费、全家孩子都能用。收到转账后在这里延长天数，每次操作都记流水备查。到期后孩子不能开新练习，家长端查看不受影响。"
    />

    <section class="card p-5 sm:p-6">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 class="section-title">全部家庭</h2>
        <p class="text-[11px] text-muted">
          有效 {{ stats.active }} · 7 天内到期 {{ stats.expiringSoon }} · 已到期 {{ stats.expired }}
        </p>
      </div>

      <LoadingBlock v-if="loading" :lines="5" label="正在读取家庭会员" class="mt-4" />
      <p v-else-if="!families.length" class="py-10 text-center text-xs text-muted">还没有家庭。</p>
      <ul v-else class="mt-4 divide-y divide-line/70">
        <li v-for="item in families" :key="item.familyId" class="flex flex-wrap items-center gap-x-3 gap-y-2 py-3.5">
          <div class="min-w-0">
            <p class="text-sm font-medium text-ink">
              {{ item.parentNickname }}
              <span v-if="item.childrenNames" class="ml-1 text-xs font-normal text-muted">孩子：{{ item.childrenNames }}</span>
            </p>
            <p class="mt-0.5 text-[11px] text-muted">
              {{ item.parentEmail || '无邮箱' }} · {{ formatDateTimeCN(item.familyCreatedAt) }} 注册
            </p>
          </div>
          <span class="rounded-full px-2 py-0.5 text-[10px] font-medium" :class="statusOf(item).class">
            {{ statusOf(item).label }}
          </span>
          <span class="text-[11px] text-muted">
            {{ item.expiresAt ? `到期 ${formatDateTimeCN(item.expiresAt)}` : '未开通' }}
          </span>
          <span class="ml-auto flex items-center gap-1.5">
            <button class="btn-ghost btn-sm" @click="openGrants(item)">
              <History :size="13" />
              流水
            </button>
            <button class="btn-primary btn-sm" @click="openExtend(item)">
              <Plus :size="13" />
              开通 / 延长
            </button>
          </span>
        </li>
      </ul>

      <p class="mt-4 flex items-center gap-1.5 text-[11px] text-muted">
        <Crown :size="12" />
        延长从原到期时间往后叠加，提前续费不吃亏；已到期的从开通当天起算。填负数可扣减天数纠错。
      </p>
    </section>

    <Modal
      :open="Boolean(extendTarget)"
      :title="extendTarget ? `为 ${extendTarget.parentNickname} 开通会员` : ''"
      description="收到转账后延长对应天数，备注建议写清收款方式和金额，方便日后对账。"
      @close="extendTarget = null"
    >
      <div class="space-y-4">
        <div>
          <p class="label">时长</p>
          <div class="flex flex-wrap gap-2">
            <button
              class="btn-ghost btn-sm"
              :class="extendDays === 30 ? '!border-forest !bg-forest-soft !text-forest' : ''"
              @click="extendDays = 30"
            >月付 · 30 天</button>
            <button
              class="btn-ghost btn-sm"
              :class="extendDays === 365 ? '!border-forest !bg-forest-soft !text-forest' : ''"
              @click="extendDays = 365"
            >年付 · 365 天</button>
            <button
              class="btn-ghost btn-sm"
              :class="extendDays === 0 ? '!border-forest !bg-forest-soft !text-forest' : ''"
              @click="extendDays = 0"
            >自定义</button>
          </div>
          <input
            v-if="extendDays === 0"
            v-model="customDays"
            class="input mt-3 w-40"
            type="number"
            placeholder="天数，负数扣减"
          >
        </div>
        <div>
          <label class="label" for="extend-note">备注（可选）</label>
          <input
            id="extend-note"
            v-model="extendNote"
            class="input"
            type="text"
            maxlength="200"
            placeholder="例如：微信转账 30 元"
          >
        </div>
        <p v-if="previewExpiry" class="rounded-xl bg-paper px-3.5 py-2.5 text-xs text-muted">
          操作后到期时间：<span class="font-medium text-ink">{{ formatDateTimeCN(previewExpiry) }}</span>
        </p>
      </div>
      <template #footer>
        <button class="btn-ghost btn-sm" @click="extendTarget = null">取消</button>
        <button class="btn-primary btn-sm" :disabled="extending || !effectiveDays" @click="confirmExtend">
          <Loader2 v-if="extending" :size="14" class="animate-spin" />
          确认开通
        </button>
      </template>
    </Modal>

    <Modal
      :open="Boolean(grantsTarget)"
      :title="grantsTarget ? `${grantsTarget.parentNickname} 的开通流水` : ''"
      description="每次试用、开通、延长、扣减都在这里，手动收款对账以此为准。"
      @close="grantsTarget = null"
    >
      <LoadingBlock v-if="grantsLoading" :lines="4" label="正在读取流水" />
      <p v-else-if="!grants.length" class="py-8 text-center text-xs text-muted">暂无流水。</p>
      <ul v-else class="max-h-[50vh] divide-y divide-line/70 overflow-y-auto">
        <li v-for="grant in grants" :key="grant.id" class="py-3">
          <p class="text-sm text-ink">
            <span :class="grant.days > 0 ? 'text-forest' : 'text-danger'">
              {{ grant.days > 0 ? `+${grant.days}` : grant.days }} 天
            </span>
            <span v-if="grant.note" class="ml-2 text-xs text-muted">{{ grant.note }}</span>
          </p>
          <p class="mt-0.5 text-[11px] text-muted">
            {{ formatDateTimeCN(grant.createdAt) }} · {{ grant.grantedBy }} 操作 ·
            操作后到期 {{ formatDateTimeCN(grant.expiresAtAfter) }}
          </p>
        </li>
      </ul>
      <template #footer>
        <button class="btn-primary btn-sm" @click="grantsTarget = null">关闭</button>
      </template>
    </Modal>
  </div>
</template>
