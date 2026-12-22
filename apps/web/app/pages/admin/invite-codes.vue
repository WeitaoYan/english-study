<script setup lang="ts">
import { Ban, Check, Copy, Link2, Loader2, Plus, Ticket } from 'lucide-vue-next'
import { formatDateTimeCN } from '@english-study/shared'

interface InviteCode {
  id: string
  code: string
  note: string | null
  createdAt: string
  status: 'unused' | 'used' | 'revoked'
  usedByNickname: string | null
  usedByEmail: string | null
  usedAt: string | null
  revokedAt: string | null
  rewardGranted: boolean
  createdByNickname: string | null
  createdByEmail: string | null
  createdByRole: string | null
}

const api = useApi()
const toast = useToast()

const codes = ref<InviteCode[]>([])
const loading = ref(true)
const count = ref(1)
const note = ref('')
const generating = ref(false)
const justCreated = ref<string[]>([])
const revokingId = ref('')
const copiedKey = ref('')

const stats = computed(() => ({
  unused: codes.value.filter((item) => item.status === 'unused').length,
  used: codes.value.filter((item) => item.status === 'used').length,
  revoked: codes.value.filter((item) => item.status === 'revoked').length,
}))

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
    const result = await api.get<{ data: InviteCode[] }>('/admin/invite-codes')
    codes.value = result.data || []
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
    const result = await api.post<{ data: Array<{ id: string; code: string }> }>('/admin/invite-codes', {
      count: count.value,
      note: note.value.trim() || undefined,
    })
    justCreated.value = (result.data || []).map((item) => item.code)
    note.value = ''
    toast.success(`已生成 ${justCreated.value.length} 个邀请码`)
    await load()
  } catch (error) {
    toast.error(errorMessage(error, '生成失败'))
  } finally {
    generating.value = false
  }
}

async function revoke(item: InviteCode) {
  if (revokingId.value) return
  revokingId.value = item.id
  try {
    await api.post(`/admin/invite-codes/${item.id}/revoke`)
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
      eyebrow="管理端 · 邀请码"
      title="注册邀请码"
      description="家长注册必须持有邀请码，一个码只能用一次。已注册家长也能在家长端自助创建邀请码，朋友注册成功后创建人得一个月会员奖励；这里能看到每个码是谁创建的、奖励发没发。"
    />

    <section class="card p-5 sm:p-6">
      <div class="flex flex-wrap items-end gap-3">
        <div>
          <label class="label" for="invite-count">生成数量</label>
          <select id="invite-count" v-model.number="count" class="input w-28">
            <option :value="1">1 个</option>
            <option :value="5">5 个</option>
            <option :value="10">10 个</option>
            <option :value="20">20 个</option>
          </select>
        </div>
        <div class="min-w-48 flex-1">
          <label class="label" for="invite-note">备注（可选）</label>
          <input
            id="invite-note"
            v-model="note"
            class="input"
            type="text"
            maxlength="100"
            placeholder="例如：发给张妈妈"
          >
        </div>
        <button class="btn-primary" :disabled="generating" @click="generate">
          <Loader2 v-if="generating" :size="15" class="animate-spin" />
          <Plus v-else :size="15" />
          生成邀请码
        </button>
      </div>

      <div v-if="justCreated.length" class="mt-5 rounded-2xl border border-forest/20 bg-forest-soft/40 p-4">
        <p class="text-xs font-medium text-ink">刚生成的邀请码（发给对方即可）：</p>
        <ul class="mt-3 space-y-2">
          <li v-for="code in justCreated" :key="code" class="flex flex-wrap items-center gap-2">
            <span class="font-mono text-base font-semibold tracking-widest text-ink">{{ formatCode(code) }}</span>
            <button class="btn-ghost btn-sm" @click="copyText(`new-code-${code}`, formatCode(code), '邀请码已复制')">
              <Check v-if="copiedKey === `new-code-${code}`" :size="13" />
              <Copy v-else :size="13" />
              复制邀请码
            </button>
            <button class="btn-ghost btn-sm" @click="copyText(`new-link-${code}`, registerLink(code), '注册链接已复制')">
              <Check v-if="copiedKey === `new-link-${code}`" :size="13" />
              <Link2 v-else :size="13" />
              复制注册链接
            </button>
          </li>
        </ul>
      </div>
    </section>

    <section class="card mt-6 p-5 sm:p-6">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 class="section-title">全部邀请码</h2>
        <p class="text-[11px] text-muted">
          未使用 {{ stats.unused }} · 已使用 {{ stats.used }} · 已作废 {{ stats.revoked }}
        </p>
      </div>

      <LoadingBlock v-if="loading" :lines="5" label="正在读取邀请码" class="mt-4" />
      <p v-else-if="!codes.length" class="py-10 text-center text-xs text-muted">
        还没有邀请码，先在上面生成几个。
      </p>
      <ul v-else class="mt-4 divide-y divide-line/70">
        <li v-for="item in codes" :key="item.id" class="flex flex-wrap items-center gap-x-3 gap-y-2 py-3.5">
          <span
            class="font-mono text-sm font-semibold tracking-widest"
            :class="item.status === 'unused' ? 'text-ink' : 'text-muted line-through'"
          >{{ formatCode(item.code) }}</span>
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
            {{ item.createdByRole === 'admin' ? '管理员生成' : `${item.createdByNickname || '家长'}${item.createdByEmail ? `（${item.createdByEmail}）` : ''} 创建` }}
            · {{ formatDateTimeCN(item.createdAt) }}
            <template v-if="item.status === 'used'">
              · {{ item.usedByNickname || '家长' }}<template v-if="item.usedByEmail">（{{ item.usedByEmail }}）</template>
              {{ formatDateTimeCN(item.usedAt) }} 注册<template v-if="item.rewardGranted"> · 奖励已发</template>
            </template>
            <template v-else-if="item.status === 'revoked'">
              · {{ formatDateTimeCN(item.revokedAt) }} 作废
            </template>
          </span>
          <span v-if="item.status === 'unused'" class="ml-auto flex items-center gap-1.5">
            <button class="btn-ghost btn-sm" @click="copyText(`code-${item.id}`, formatCode(item.code), '邀请码已复制')">
              <Check v-if="copiedKey === `code-${item.id}`" :size="13" />
              <Copy v-else :size="13" />
              邀请码
            </button>
            <button class="btn-ghost btn-sm" @click="copyText(`link-${item.id}`, registerLink(item.code), '注册链接已复制')">
              <Check v-if="copiedKey === `link-${item.id}`" :size="13" />
              <Link2 v-else :size="13" />
              注册链接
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
        <Ticket :size="12" />
        邀请码不设过期时间；发错了人或不想再用了，在这里作废即可，已注册的账号不受影响。
      </p>
    </section>
  </div>
</template>
