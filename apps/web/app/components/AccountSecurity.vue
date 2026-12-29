<script setup lang="ts">
import { KeyRound, Loader2, Mail, MailCheck } from 'lucide-vue-next'

// 账号安全区：邮箱认证状态（不强制，未认证横幅提醒）+ 修改密码。
// 家长首页与管理员概览共用；孩子账号无邮箱、无独立密码，不渲染。
const api = useApi()
const toast = useToast()
const auth = useAuth()

const sendingVerify = ref(false)
const changePwdOpen = ref(false)
const changePwdForm = reactive({ current: '', next: '', confirm: '' })
const changingPwd = ref(false)
const changePwdError = ref('')

async function sendVerification() {
  if (sendingVerify.value) return
  sendingVerify.value = true
  try {
    await api.post('/auth/send-verification')
    toast.success('认证邮件已发送，请查收邮箱并点击链接完成认证')
  } catch (error) {
    toast.error(errorMessage(error, '认证邮件发送失败，请稍后再试'))
  } finally {
    sendingVerify.value = false
  }
}

async function changePassword() {
  if (changingPwd.value) return
  changePwdError.value = ''
  if (!changePwdForm.current) {
    changePwdError.value = '请输入当前密码'
    return
  }
  if (changePwdForm.next.length < 6) {
    changePwdError.value = '新密码至少 6 位'
    return
  }
  if (changePwdForm.next !== changePwdForm.confirm) {
    changePwdError.value = '两次输入的新密码不一致'
    return
  }
  changingPwd.value = true
  try {
    await api.post('/auth/change-password', {
      currentPassword: changePwdForm.current,
      newPassword: changePwdForm.next,
    })
    changePwdOpen.value = false
    changePwdForm.current = ''
    changePwdForm.next = ''
    changePwdForm.confirm = ''
    toast.success('密码已修改，下次登录请用新密码')
  } catch (error) {
    changePwdError.value = errorMessage(error, '修改失败，请稍后再试')
  } finally {
    changingPwd.value = false
  }
}
</script>

<template>
  <template v-if="auth.user.value && auth.user.value.role !== 'student'">
    <section
      v-if="!auth.user.value.emailVerified"
      class="mb-6 flex items-start gap-3 rounded-2xl border border-clay/25 bg-clay-soft px-4 py-4"
    >
      <Mail :size="20" class="mt-0.5 shrink-0 text-clay" />
      <div class="min-w-0 flex-1">
        <p class="text-base font-medium text-ink">邮箱尚未认证</p>
        <p class="mt-1 text-xs leading-relaxed text-muted">
          认证邮箱后，忘记密码时才能自助找回；不认证也可以正常使用。
          认证邮件会发到 {{ auth.user.value.email }}，点击邮件里的链接即可完成。
        </p>
      </div>
      <div class="flex shrink-0 flex-col gap-2 sm:flex-row">
        <button class="btn-primary btn-sm" :disabled="sendingVerify" @click="sendVerification">
          <Loader2 v-if="sendingVerify" :size="14" class="animate-spin" />
          发送认证邮件
        </button>
        <button class="btn-secondary btn-sm" @click="changePwdOpen = true">
          <KeyRound :size="14" />
          修改密码
        </button>
      </div>
    </section>
    <section
      v-else
      class="mb-6 flex items-center gap-3 rounded-2xl border border-forest/15 bg-forest-soft/60 px-4 py-3"
    >
      <MailCheck :size="18" class="shrink-0 text-forest" />
      <p class="min-w-0 flex-1 text-xs leading-relaxed text-muted">
        邮箱 {{ auth.user.value.email }} 已认证，忘记密码时可通过邮箱自助找回。
      </p>
      <button class="btn-secondary btn-sm shrink-0" @click="changePwdOpen = true">
        <KeyRound :size="14" />
        修改密码
      </button>
    </section>

    <Modal
      :open="changePwdOpen"
      title="修改密码"
      description="输入当前密码和新密码（至少 6 位）。修改成功后，下次登录请用新密码。"
      @close="changePwdOpen = false"
    >
      <div class="space-y-4">
        <div>
          <label class="label" for="pwd-current">当前密码</label>
          <input id="pwd-current" v-model="changePwdForm.current" class="input" type="password" autocomplete="current-password" placeholder="请输入当前密码">
        </div>
        <div>
          <label class="label" for="pwd-next">新密码</label>
          <input id="pwd-next" v-model="changePwdForm.next" class="input" type="password" autocomplete="new-password" placeholder="至少 6 位">
        </div>
        <div>
          <label class="label" for="pwd-confirm">确认新密码</label>
          <input id="pwd-confirm" v-model="changePwdForm.confirm" class="input" type="password" autocomplete="new-password" placeholder="再输入一次新密码" @keyup.enter="changePassword">
        </div>
        <p v-if="changePwdError" class="rounded-xl border border-danger/15 bg-danger-soft px-3.5 py-2.5 text-xs text-danger">
          {{ changePwdError }}
        </p>
      </div>
      <template #footer>
        <button class="btn-secondary" @click="changePwdOpen = false">取消</button>
        <button class="btn-primary" :disabled="changingPwd" @click="changePassword">
          <Loader2 v-if="changingPwd" :size="15" class="animate-spin" />
          确认修改
        </button>
      </template>
    </Modal>
  </template>
</template>
