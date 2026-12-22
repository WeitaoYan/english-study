<script setup lang="ts">
import { Ban, Check, Copy, Gift, Link2, Loader2, Plus, Ticket, Users } from 'lucide-vue-next'
import { formatDateTimeCN } from '@english-study/shared'

interface InviteCode {
  id: string
  code: string
  note: string | null
  createdAt: string
  status: 'unused' | 'used' | 'revoked'
  usedByNickname: string | null
  usedAt: string | null
  rewardGranted: boolean
}

const api = useApi()
const toast = useToast()

const codes = ref<InviteCode[]>([])
const loading = ref(true)
const note = ref('')
const generating = ref(false)
const revokingId = ref('')
const copiedKey = ref('')
const rewardDays = ref(30)
const unusedLimit = ref(5)
const unusedCount = ref(0)
const invitedCount = ref(0)
const totalRewardDays = ref(0)

function formatCode(code: string) {
  return code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code
}

function registerLink(code: string) {
  return `${window.location.origin}/register?code=${formatCode(code)}`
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
    const result = await api.get<{
      data: InviteCode[]
      rewardDays: number
      unusedLimit: number
      unusedCount: number
      invitedCount: number
      totalRewardDays: number
    }>('/parent/invite-codes')
    codes.value = result.data || []
    rewardDays.value = result.rewardDays
    unusedLimit.value = result.unusedLimit
    unusedCount.value = result.unusedCount
    invitedCount.value = result.invitedCount
    totalRewardDays.value = result.totalRewardDays
  } catch (error) {
    toast.error(errorMessage(error, '邀请码加载失败'))
  } finally {
    loading.value = false
  }
}

async function generate() {
  if (generating.value) return
  generating.value = true
  try {
    await api.post('/parent/invite-codes', { note: note.value.trim() || undefined })
    note.value = ''
    toast.success('邀请码已创建，把注册链接发给朋友吧')
    await load()
  } catch (error) {
    toast.error(errorMessage(error, '创建失败'))
  } finally {
    generating.value = false
  }
}

async function revoke(item: InviteCode) {
  if (revokingId.value) return
  revokingId.value = item.id
  try {
    await api.post(`/parent/invite-codes/${item.id}/revoke`)
    toast.success('邀请码已作废')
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
      eyebrow="家长端 · 邀请好友"
      :title="`邀请朋友注册，得 ${rewardDays} 天会员`"
      description="本站为邀请制。创建邀请码发给朋友，对方用你的邀请码注册成功后，你的家庭会员自动延长一个月；对方注册后也有 14 天免费试用。一个邀请码只能用一次。"
    />

    <section class="grid gap-4 sm:grid-cols-3">
      <div class="card p-5">
        <p class="flex items-center gap-2 text-sm text-muted">
          <Users :size="16" /> 已成功邀请
        </p>
        <p class="mt-2 font-display text-3xl text-ink">{{ invitedCount }} 人</p>
      </div>
      <div class="card p-5">
        <p class="flex items-center gap-2 text-sm text-muted">
          <Gift :size="16" /> 累计获得奖励
        </p>
        <p class="mt-2 font-display text-3xl text-ink">{{ totalRewardDays }} 天会员</p>
      </div>
      <div class="card p-5">
        <p class="flex items-center gap-2 text-sm text-muted">
          <Ticket :size="16" /> 未使用邀请码
        </p>
        <p class="mt-2 font-display text-3xl text-ink">{{ unusedCount }} / {{ unusedLimit }}</p>
      </div>
    </section>

    <section class="card mt-4 p-5 sm:p-6">
      <div class="flex flex-wrap items-end gap-3">
        <div class="min-w-52 flex-1">
          <label class="label" for="invite-note">备注（可选，自己看的，如发给谁）</label>
          <input
            id="invite-note"
            v-model="note"
            class="input"
            type="text"
            maxlength="50"
            placeholder="例如：发给同班的李妈妈"
          >
        </div>
        <button
          class="btn-primary"
          type="button"
          :disabled="generating || unusedCount >= unusedLimit"
          @click="generate"
        >
          <Loader2 v-if="generating" :size="16" class="animate-spin" />
          <Plus v-else :size="16" />
          创建邀请码
        </button>
      </div>
      <p v-if="unusedCount >= unusedLimit" class="mt-3 text-sm text-muted">
        你已有 {{ unusedLimit }} 个未使用的邀请码，先把它们发出去，用掉或作废后可再创建。
      </p>
    </section>

    <section class="card mt-4 p-5 sm:p-6">
      <h3 class="font-display text-xl text-ink">我的邀请码</h3>
      <div v-if="loading" class="mt-6 flex items-center gap-2 text-sm text-muted">
        <Loader2 :size="16" class="animate-spin" /> 加载中…
      </div>
      <p v-else-if="!codes.length" class="mt-4 text-sm text-muted">
        还没有邀请码，点上面的「创建邀请码」生成一个发给朋友。
      </p>
      <ul v-else class="mt-4 divide-y divide-line/70">
        <li v-for="item in codes" :key="item.id" class="flex flex-wrap items-center gap-3 py-3.5">
          <span class="font-mono text-base tracking-wider text-ink">{{ formatCode(item.code) }}</span>
          <span v-if="item.status === 'unused'" class="chip-forest">未使用</span>
          <span v-else-if="item.status === 'used'" class="chip border-ocean/15 bg-ocean-soft text-ocean">
            已注册{{ item.usedByNickname ? ` · ${item.usedByNickname}` : '' }}
          </span>
          <span v-else class="chip">已作废</span>
          <span v-if="item.rewardGranted" class="chip-clay">奖励已到账 +{{ rewardDays }} 天</span>
          <span class="text-sm text-muted">
            {{ item.note ? `${item.note} · ` : '' }}{{ formatDateTimeCN(item.createdAt) }} 创建
          </span>
          <span v-if="item.status === 'unused'" class="ml-auto flex gap-2">
            <button
              class="btn-ghost btn-sm"
              type="button"
              @click="copyText(`link-${item.id}`, registerLink(item.code), '注册链接已复制，发给朋友即可')"
            >
              <Check v-if="copiedKey === `link-${item.id}`" :size="15" />
              <Link2 v-else :size="15" />
              复制注册链接
            </button>
            <button
              class="btn-ghost btn-sm"
              type="button"
              @click="copyText(`code-${item.id}`, formatCode(item.code), '邀请码已复制')"
            >
              <Check v-if="copiedKey === `code-${item.id}`" :size="15" />
              <Copy v-else :size="15" />
              复制码
            </button>
            <button
              class="btn-ghost btn-sm !text-danger"
              type="button"
              :disabled="revokingId === item.id"
              @click="revoke(item)"
            >
              <Loader2 v-if="revokingId === item.id" :size="15" class="animate-spin" />
              <Ban v-else :size="15" />
              作废
            </button>
          </span>
        </li>
      </ul>
    </section>
  </div>
</template>
