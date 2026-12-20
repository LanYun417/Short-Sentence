<script setup lang="ts">
/**
 * 全局错误页（404 / 500 等）。
 *
 * 为什么需要自定义：Nuxt 默认错误页对 SEO 不友好（没有 noindex，也没有回站内的链接）。
 * 这里统一输出 `noindex, nofollow`，避免错误 URL 被收录；同时给出回首页 / 下载页的
 * 明确出口，让误入旧书签（如已合并的 /ai、/library）的访客一屏就能回到正轨。
 * 注意：错误状态码由 Nuxt 依据传入的 error.statusCode 自动设置（404 仍是 404），
 * 不要在这里改成 200。
 */
import type { NuxtError } from '#app';

const props = defineProps<{ error: NuxtError }>();

const is404 = computed(() => props.error?.statusCode === 404);

useHead({
  title: is404.value ? '页面不存在' : '页面出错了',
  meta: [{ name: 'robots', content: 'noindex, nofollow' }],
});
</script>

<template>
  <NuxtLayout>
    <div class="mx-auto flex max-w-xl flex-col items-center px-4 py-16 text-center md:py-24">
      <AppLogo class="h-16 w-16" />
      <p class="mt-4 text-5xl font-bold tabular-nums text-slate-800 dark:text-slate-100">
        {{ error?.statusCode ?? 500 }}
      </p>
      <h1 class="mt-2 text-xl font-semibold text-slate-800 dark:text-slate-100">
        {{ is404 ? '页面不存在或已被移动' : '页面出错了，请稍后再试' }}
      </h1>
      <p class="mt-2 text-sm leading-relaxed text-slate-500 dark:text-slate-400">
        {{
          is404
            ? '你访问的地址可能有误，或该页面已合并到「功能」页。可以回到首页继续学习。'
            : '服务暂时不可用，请稍后刷新重试；如果持续出现，欢迎通过反馈告诉我们。'
        }}
      </p>
      <div class="mt-6 flex flex-wrap items-center justify-center gap-3">
        <UButton icon="i-lucide-house" @click="clearError({ redirect: '/' })">回到首页</UButton>
        <UButton color="neutral" variant="soft" icon="i-lucide-download" @click="clearError({ redirect: '/download' })">
          下载 App
        </UButton>
      </div>
    </div>
  </NuxtLayout>
</template>
