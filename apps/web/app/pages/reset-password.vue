<script setup lang="ts">
import { ArrowRight, BookOpen, Loader2 } from 'lucide-vue-next'

definePageMeta({ layout: false })

const route = useRoute()
const api = useApi()
const toast = useToast()

const password = ref('')
const confirm = ref('')
const error = ref('')
const submitting = ref(false)

async function submit() {
  if (submitting.value) return
  error.value = ''
  const token = typeof route.query.token === 'string' ? route.query.token : ''
  if (!token) {
    error.value = '找回链接不完整，请重新申请找回密码'
    return
  }
  if (password.value.length < 6) {
    error.value = '密码至少 6 位'
    return
  }
  if (password.value !== confirm.value) {
    error.value = '两次输入的新密码不一致'
    return
  }
  submitting.value = true
  try {
    await api.post('/auth/reset-password', { token, password: password.value })
    toast.success('密码已重置，请用新密码登录')
    await navigateTo('/login')
  } catch (err) {
    error.value = errorMessage(err, '重置失败，请重新申请找回密码')
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <div class="flex min-h-screen items-center justify-center px-5 py-10 sm:px-10">
    <div class="w-full max-w-md">
      <div class="flex items-center gap-3">
        <span class="grid size-11 place-items-center rounded-2xl bg-forest text-white">
          <BookOpen :size="21" />
        </span>
        <div>
          <p class="font-display text-2xl tracking-tight text-ink">单词簿</p>
          <p class="text-[10px] tracking-[0.2em] text-muted">WORD NOTEBOOK</p>
        </div>
      </div>

      <p class="eyebrow mt-9">找回密码</p>
      <h1 class="mt-2 font-display text-3xl tracking-tight text-ink">设置新密码</h1>
      <p class="mt-2.5 text-sm leading-relaxed text-muted">
        新密码至少 6 位。设置成功后，这个链接即失效，请用新密码重新登录。
      </p>

      <form class="mt-8 space-y-4" @submit.prevent="submit">
        <div>
          <label class="label" for="password">新密码</label>
          <input
            id="password"
            v-model="password"
            class="input"
            type="password"
            autocomplete="new-password"
            placeholder="至少 6 位"
          >
        </div>
        <div>
          <label class="label" for="confirm">确认新密码</label>
          <input
            id="confirm"
            v-model="confirm"
            class="input"
            type="password"
            autocomplete="new-password"
            placeholder="再输入一次新密码"
          >
        </div>
        <p v-if="error" class="rounded-xl border border-danger/15 bg-danger-soft px-3.5 py-2.5 text-xs text-danger">
          {{ error }}
        </p>
        <button class="btn-primary w-full !py-3" type="submit" :disabled="submitting">
          <Loader2 v-if="submitting" :size="16" class="animate-spin" />
          <template v-else>
            确认重置密码
            <ArrowRight :size="16" />
          </template>
        </button>
      </form>

      <p class="mt-6 text-center text-xs text-muted">
        链接过期了？
        <NuxtLink to="/forgot-password" class="font-medium text-forest underline underline-offset-2">重新申请找回</NuxtLink>
      </p>
    </div>
  </div>
</template>
