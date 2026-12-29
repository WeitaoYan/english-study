<script setup lang="ts">
import { ArrowRight, BookOpen, Loader2 } from 'lucide-vue-next'

definePageMeta({ layout: false })

const api = useApi()

const email = ref('')
const error = ref('')
const sent = ref(false)
const submitting = ref(false)

async function submit() {
  if (submitting.value) return
  error.value = ''
  sent.value = false
  const value = email.value.trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
    error.value = '请输入正确的邮箱'
    return
  }
  submitting.value = true
  try {
    await api.post('/auth/forgot-password', { email: value })
    sent.value = true
  } catch (err) {
    error.value = errorMessage(err, '找回请求失败，请稍后再试')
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
      <h1 class="mt-2 font-display text-3xl tracking-tight text-ink">通过邮箱重置密码</h1>
      <p class="mt-2.5 text-sm leading-relaxed text-muted">
        输入注册邮箱，我们会发送重置链接（1 小时内有效）。
        只有事先认证过的邮箱才能自助找回；还没认证的，请联系管理员处理。
      </p>

      <form class="mt-8 space-y-4" @submit.prevent="submit">
        <div>
          <label class="label" for="email">邮箱</label>
          <input
            id="email"
            v-model="email"
            class="input"
            type="email"
            autocomplete="username"
            placeholder="请输入注册邮箱"
          >
        </div>
        <p v-if="error" class="rounded-xl border border-danger/15 bg-danger-soft px-3.5 py-2.5 text-xs text-danger">
          {{ error }}
        </p>
        <p v-if="sent" class="rounded-xl border border-forest/15 bg-forest-soft px-3.5 py-2.5 text-xs text-forest-deep">
          重置链接已发送到你的邮箱，请查收（没收到可以看一下垃圾邮件箱）。
        </p>
        <button class="btn-primary w-full !py-3" type="submit" :disabled="submitting">
          <Loader2 v-if="submitting" :size="16" class="animate-spin" />
          <template v-else>
            发送重置链接
            <ArrowRight :size="16" />
          </template>
        </button>
      </form>

      <p class="mt-6 text-center text-xs text-muted">
        想起密码了？
        <NuxtLink to="/login" class="font-medium text-forest underline underline-offset-2">回到登录</NuxtLink>
      </p>
    </div>
  </div>
</template>
