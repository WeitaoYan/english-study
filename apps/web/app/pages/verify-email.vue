<script setup lang="ts">
import { BookOpen, CheckCircle2, Loader2, XCircle } from 'lucide-vue-next'

definePageMeta({ layout: false })

const route = useRoute()
const api = useApi()
const auth = useAuth()

const state = ref<'loading' | 'ok' | 'error'>('loading')
const error = ref('')

onMounted(async () => {
  const token = typeof route.query.token === 'string' ? route.query.token : ''
  if (!token) {
    state.value = 'error'
    error.value = '认证链接不完整，请登录后重新发送认证邮件'
    return
  }
  try {
    await api.post('/auth/verify-email', { token })
    state.value = 'ok'
    // 已登录时刷新用户状态，家长首页横幅随即消失。
    if (auth.user.value) await auth.fetchMe(true)
  } catch (err) {
    state.value = 'error'
    error.value = errorMessage(err, '认证链接无效或已过期，请登录后重新发送认证邮件')
  }
})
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

      <div class="card mt-8 p-6 text-center">
        <Loader2 v-if="state === 'loading'" :size="36" class="mx-auto animate-spin text-forest" />
        <CheckCircle2 v-else-if="state === 'ok'" :size="36" class="mx-auto text-forest" />
        <XCircle v-else :size="36" class="mx-auto text-danger" />
        <h1 class="mt-4 font-display text-2xl tracking-tight text-ink">
          {{ state === 'loading' ? '正在认证邮箱…' : state === 'ok' ? '邮箱认证成功' : '邮箱认证失败' }}
        </h1>
        <p class="mt-2 text-sm leading-relaxed text-muted">
          <template v-if="state === 'ok'">
            之后忘记密码时，可以通过这个邮箱自助找回。
          </template>
          <template v-else-if="state === 'error'">{{ error }}</template>
        </p>
        <NuxtLink
          v-if="state !== 'loading'"
          :to="auth.user.value ? auth.home.value : '/login'"
          class="btn-primary mt-6 inline-flex !px-6"
        >
          {{ auth.user.value ? '回到工作台' : '去登录' }}
        </NuxtLink>
      </div>
    </div>
  </div>
</template>
