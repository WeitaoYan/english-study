<script setup lang="ts">
import {
  ArrowRight,
  CheckCircle2,
  Clock3,
  Crown,
  Gift,
  Loader2,
  Plus,
  TicketPercent,
  Users,
} from 'lucide-vue-next'
import { formatDateFullCN, formatDateTimeCN, MEMBERSHIP_PRICE_TEXT, type ChildSummary, type MembershipInfo } from '@english-study/shared'

const api = useApi()
const toast = useToast()
const auth = useAuth()

const children = ref<ChildSummary[]>([])
const membership = ref<MembershipInfo | null>(null)
const loading = ref(true)
const createOpen = ref(false)
const createForm = reactive({ nickname: '', relation: '孩子' })
const creating = ref(false)
const createError = ref('')
const switchingId = ref('')
const redeemOpen = ref(false)
const redeemCode = ref('')
const redeeming = ref(false)
const redeemError = ref('')

const activeChildren = computed(() => children.value.filter((child) => child.status === 'active'))
const totalPending = computed(() => children.value.reduce((sum, child) => sum + child.pendingRewards, 0))
const learnedToday = computed(() => children.value.filter((child) => child.today.answered > 0).length)

// 会员卡片状态：存量家庭回填的 2099 到期按长期有效展示，不显示具体日期和剩余天数。
const membershipLongTerm = computed(() => !!membership.value?.active && membership.value.daysLeft > 3650)
const membershipStatus = computed(() => {
  const info = membership.value
  if (!info) return ''
  if (!info.active) return info.expiresAt ? '已到期' : '未开通'
  if (membershipLongTerm.value) return '长期有效'
  if (info.trial) return '试用中'
  return '会员有效'
})

async function load() {
  loading.value = true
  try {
    const [response, membershipResult] = await Promise.all([
      api.get<{ data: ChildSummary[] }>('/parent/children'),
      api.get<MembershipInfo>('/parent/membership').catch(() => null),
    ])
    children.value = response.data || []
    membership.value = membershipResult
  } catch (error) {
    toast.error(errorMessage(error, '孩子列表加载失败'))
  } finally {
    loading.value = false
  }
}

async function createChild() {
  if (creating.value) return
  createError.value = ''
  if (!createForm.nickname.trim()) {
    createError.value = '请填写孩子昵称'
    return
  }
  creating.value = true
  try {
    await api.post('/parent/children', {
      nickname: createForm.nickname.trim(),
      relation: createForm.relation.trim() || '孩子',
    })
    toast.success('孩子账号已创建，可直接切换到孩子视角')
    createOpen.value = false
    createForm.nickname = ''
    createForm.relation = '孩子'
    await load()
  } catch (error) {
    createError.value = errorMessage(error, '创建失败')
  } finally {
    creating.value = false
  }
}

async function switchToChild(child: ChildSummary) {
  if (switchingId.value) return
  switchingId.value = child.id
  try {
    await auth.switchToChild(child.id)
    toast.success(`已切换到 ${child.nickname} 的视角`)
    await navigateTo('/student')
  } catch (error) {
    toast.error(errorMessage(error, '切换失败'))
  } finally {
    switchingId.value = ''
  }
}

async function redeem() {
  if (redeeming.value) return
  redeemError.value = ''
  if (!redeemCode.value.trim()) {
    redeemError.value = '请填写兑换码'
    return
  }
  redeeming.value = true
  try {
    const result = await api.post<MembershipInfo & { days: number }>('/parent/membership/redeem', {
      code: redeemCode.value.trim(),
    })
    membership.value = result
    redeemOpen.value = false
    redeemCode.value = ''
    toast.success(`兑换成功，会员已延长 ${result.days} 天，有效至 ${formatDateTimeCN(result.expiresAt)}`)
  } catch (error) {
    redeemError.value = errorMessage(error, '兑换失败，请稍后再试')
  } finally {
    redeeming.value = false
  }
}

onMounted(load)
</script>

<template>
  <div>
    <PageHeader
      eyebrow="家长端"
      title="孩子的学习情况"
      description="查看今日学习、本周进度与待确认奖励。所有报告来自原始答题记录。"
    >
      <template #actions>
        <button class="btn-primary" @click="createOpen = true">
          <Plus :size="16" />
          创建孩子账号
        </button>
      </template>
    </PageHeader>


    <AccountSecurity />

    <section
      v-if="membership"
      class="mb-6 flex items-start gap-3 rounded-2xl border px-4 py-4"
      :class="!membership.active
        ? 'border-danger/20 bg-danger-soft'
        : membership.daysLeft <= 7 && !membershipLongTerm
          ? 'border-clay/25 bg-clay-soft'
          : 'border-forest/15 bg-forest-soft/60'"
    >
      <Crown
        :size="20"
        class="mt-0.5 shrink-0"
        :class="!membership.active ? 'text-danger' : membership.daysLeft <= 7 && !membershipLongTerm ? 'text-clay' : 'text-forest'"
      />
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-2">
          <p class="text-base font-medium text-ink">家庭会员</p>
          <span
            :class="!membership.active ? 'chip-danger' : membership.daysLeft <= 7 && !membershipLongTerm ? 'chip-clay' : 'chip-forest'"
          >{{ membershipStatus }}</span>
        </div>
        <p class="mt-1.5 text-sm text-ink">
          <template v-if="membershipLongTerm">长期有效，一个会员全家孩子都能用。</template>
          <template v-else-if="membership.active">
            有效期至 <span class="font-medium">{{ formatDateFullCN(membership.expiresAt) }}</span>，还剩 {{ membership.daysLeft }} 天。
          </template>
          <template v-else-if="membership.expiresAt">
            已于 {{ formatDateFullCN(membership.expiresAt) }} 到期，孩子暂时不能开始新的练习。
          </template>
          <template v-else>尚未开通会员，孩子暂时不能开始新的练习。</template>
        </p>
        <p class="mt-1 text-xs leading-relaxed text-muted">
          <template v-if="!membership.active">
            学习报告和已学内容都还在，不会丢失。续费 {{ MEMBERSHIP_PRICE_TEXT }}，一个会员全家孩子都能用；
            有兑换码可在这里自助兑换、立即恢复练习，也可以联系管理员转账开通。
          </template>
          <template v-else-if="membership.trial && !membershipLongTerm">
            这是注册赠送的试用期，到期后孩子将不能开始新的练习。续费 {{ MEMBERSHIP_PRICE_TEXT }}，
            有兑换码可在这里自助兑换，也可以联系管理员转账开通；提前续费从原到期时间往后叠加，不吃亏。
          </template>
          <template v-else-if="membership.daysLeft <= 7 && !membershipLongTerm">
            到期后孩子将不能开始新的练习。续费 {{ MEMBERSHIP_PRICE_TEXT }}，有兑换码可在这里自助兑换，
            也可以联系管理员转账开通；提前续费从原到期时间往后叠加，不吃亏。
          </template>
          <template v-else>
            一个会员全家孩子都能用。续费 {{ MEMBERSHIP_PRICE_TEXT }}，有兑换码可在这里自助兑换；
            提前续费从原到期时间往后叠加，不吃亏。
          </template>
          <NuxtLink to="/parent/invite" class="font-medium text-forest underline-offset-2 hover:underline">邀请朋友注册</NuxtLink>成功还能得一个月会员。
          公测期间免费使用，会员到期直接联系管理员即可免费开通。
        </p>
      </div>
      <button class="btn-primary btn-sm shrink-0" @click="redeemOpen = true">
        <TicketPercent :size="14" />
        兑换码续费
      </button>
    </section>

    <LoadingBlock v-if="loading" :lines="5" label="正在读取孩子学习数据" />

    <template v-else>
      <section class="grid grid-cols-3 gap-3">
        <div class="card p-5">
          <p class="text-[11px] text-muted">已绑定孩子</p>
          <p class="mt-2 font-display text-3xl text-ink">{{ activeChildren.length }}</p>
        </div>
        <div class="card p-5">
          <p class="text-[11px] text-muted">今日已学习</p>
          <p class="mt-2 font-display text-3xl text-forest">{{ learnedToday }}</p>
        </div>
        <div class="card p-5">
          <p class="text-[11px] text-muted">待确认奖励</p>
          <p class="mt-2 font-display text-3xl" :class="totalPending ? 'text-clay' : 'text-ink'">{{ totalPending }}</p>
        </div>
      </section>

      <div class="mt-7 flex items-end justify-between">
        <div>
          <p class="eyebrow">孩子列表</p>
          <h2 class="mt-1 section-title">点击查看完整学习报告</h2>
        </div>
        <span class="text-[11px] text-muted">{{ children.length }} 条绑定记录</span>
      </div>

      <div v-if="children.length" class="mt-4 grid gap-4 lg:grid-cols-2">
        <template v-for="child in children" :key="child.id">
          <article
            v-if="child.status === 'active'"
            class="card group overflow-hidden transition hover:-translate-y-0.5 hover:border-forest/25 hover:shadow-[0_24px_50px_-34px_rgba(34,48,42,0.5)]"
          >
            <div class="flex items-start gap-4 p-5">
              <span class="grid size-14 shrink-0 place-items-center rounded-2xl bg-forest-soft font-display text-xl text-forest">
                {{ child.nickname.charAt(0) }}
              </span>
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-2">
                  <p class="text-base font-medium text-ink">{{ child.nickname }}</p>
                  <span class="chip">{{ child.relation }}</span>
                  <span v-if="child.pendingRewards" class="chip-clay">{{ child.pendingRewards }} 条待确认</span>
                </div>
                <div class="mt-4 grid grid-cols-3 gap-2">
                  <div class="rounded-xl bg-paper/80 px-3 py-2.5">
                    <p class="text-[9px] text-muted">今日答题</p>
                    <p class="mt-1 text-sm font-medium text-ink">{{ child.today.answered }}</p>
                  </div>
                  <div class="rounded-xl bg-paper/80 px-3 py-2.5">
                    <p class="text-[9px] text-muted">今日正确率</p>
                    <p class="mt-1 text-sm font-medium text-ink">{{ child.today.accuracy }}%</p>
                  </div>
                  <div class="rounded-xl bg-paper/80 px-3 py-2.5">
                    <p class="text-[9px] text-muted">今日时长</p>
                    <p class="mt-1 text-sm font-medium text-ink">{{ child.today.minutes }} 分</p>
                  </div>
                </div>
              </div>
            </div>
            <div class="flex items-center justify-between border-t border-line/70 bg-paper/40 px-5 py-3">
              <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-[10px] text-muted">
                <span class="inline-flex items-center gap-1"><Clock3 :size="11" /> 本周 {{ child.week.activeDays }} 天有学习</span>
                <span class="inline-flex items-center gap-1"><CheckCircle2 :size="11" /> 新学 {{ child.week.newWords }} 词</span>
                <span v-if="child.weakWords" class="inline-flex items-center gap-1 text-clay"><Gift :size="11" /> {{ child.weakWords }} 个薄弱词</span>
              </div>
              <div class="flex shrink-0 items-center gap-1.5">
                <NuxtLink :to="`/parent/children/${child.id}`" class="btn-ghost btn-sm">
                  查看报告
                  <ArrowRight :size="13" />
                </NuxtLink>
                <button class="btn-primary btn-sm" :disabled="switchingId === child.id" @click="switchToChild(child)">
                  <Loader2 v-if="switchingId === child.id" :size="13" class="animate-spin" />
                  进入孩子视角
                </button>
              </div>
            </div>
          </article>

          <div v-else class="card flex flex-col justify-between border-dashed p-5">
            <div class="flex items-start gap-4">
              <span class="grid size-14 shrink-0 place-items-center rounded-2xl bg-paper-deep font-display text-xl text-muted">
                {{ child.nickname.charAt(0) }}
              </span>
              <div>
                <div class="flex items-center gap-2">
                  <p class="text-base font-medium text-ink">{{ child.nickname }}</p>
                  <span class="chip-clay">待学生确认</span>
                </div>
                <p class="mt-1 text-[11px] text-muted">{{ child.relation }}</p>
                <p class="mt-3 text-xs leading-relaxed text-muted">
                  待学生确认。学生登录后，在“奖励进度”页确认即可查看数据。
                </p>
              </div>
            </div>
          </div>
        </template>
      </div>

      <EmptyState
        v-else
        title="还没有孩子账号"
        description="直接创建孩子账号，无需邮箱；管理员也可以在管理端建立家庭绑定。"
      >
        <template #icon><Users :size="18" /></template>
        <template #action>
          <button class="btn-primary" @click="createOpen = true">
            <Plus :size="15" />
            创建第一个孩子
          </button>
        </template>
      </EmptyState>
    </template>

    <Modal
      :open="createOpen"
      title="创建孩子账号"
      description="孩子无需邮箱，创建后立即启用；家长登录后可切换到孩子视角，每个孩子各自完成自己的练习与复习。"
      @close="createOpen = false"
    >
      <div class="space-y-4">
        <div>
          <label class="label" for="create-nickname">孩子昵称</label>
          <input
            id="create-nickname"
            v-model="createForm.nickname"
            class="input"
            type="text"
            placeholder="例如：小满"
            maxlength="50"
          >
        </div>
        <div>
          <label class="label" for="create-relation">关系</label>
          <select id="create-relation" v-model="createForm.relation" class="input">
            <option value="孩子">孩子</option>
            <option value="女儿">女儿</option>
            <option value="儿子">儿子</option>
            <option value="学生">学生</option>
          </select>
        </div>
        <p v-if="createError" class="rounded-xl border border-danger/15 bg-danger-soft px-3.5 py-2.5 text-xs text-danger">
          {{ createError }}
        </p>
      </div>
      <template #footer>
        <button class="btn-secondary" @click="createOpen = false">取消</button>
        <button class="btn-primary" :disabled="creating" @click="createChild">
          <Loader2 v-if="creating" :size="15" class="animate-spin" />
          创建孩子账号
        </button>
      </template>
    </Modal>

    <Modal
      :open="redeemOpen"
      title="兑换码续费"
      description="输入管理员发放的兑换码，兑换成功立即延长全家会员。提前兑换从原到期时间往后叠加，不吃亏；一个兑换码只能用一次。"
      @close="redeemOpen = false"
    >
      <div class="space-y-4">
        <div>
          <label class="label" for="redeem-code">兑换码</label>
          <input
            id="redeem-code"
            v-model="redeemCode"
            class="input font-mono uppercase tracking-widest"
            type="text"
            placeholder="例如：ABCD-EFGH-JKMN"
            maxlength="32"
            autocomplete="off"
            @keyup.enter="redeem"
          >
        </div>
        <p v-if="redeemError" class="rounded-xl border border-danger/15 bg-danger-soft px-3.5 py-2.5 text-xs text-danger">
          {{ redeemError }}
        </p>
      </div>
      <template #footer>
        <button class="btn-secondary" @click="redeemOpen = false">取消</button>
        <button class="btn-primary" :disabled="redeeming" @click="redeem">
          <Loader2 v-if="redeeming" :size="15" class="animate-spin" />
          <TicketPercent v-else :size="15" />
          立即兑换
        </button>
      </template>
    </Modal>


  </div>
</template>
