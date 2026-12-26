<script setup lang="ts">
/**
 * 「下载 App」入口，两种呈现，均跳转独立下载页 `/download`：
 * - `card`（默认）：我的页快捷入口宫格里的一格（图标 + 文字，由父级宫格统一排版）；
 * - `link`：登录/注册页底部的轻量文字链接——**未登录用户也要能下载 App**。
 *
 * 版本信息与安装包下载全部在 /download 完成（专用接口 /api/client/app/download/:id
 * 绕过 /static 防盗链并统计下载量），这里只负责把用户带过去。
 */
withDefaults(defineProps<{ variant?: 'card' | 'link' }>(), { variant: 'card' });
</script>

<template>
  <!-- 我的页：快捷入口宫格里的下载格 -->
  <NuxtLink
    v-if="variant === 'card'"
    to="/download"
    class="group flex flex-col items-center gap-1.5 rounded-xl px-2 py-3 text-center transition hover:bg-slate-50 active:scale-95 dark:hover:bg-slate-800/60"
  >
    <span
      class="relative grid h-9 w-9 place-items-center rounded-full bg-sky-50 text-sky-600 transition group-hover:bg-sky-100 dark:bg-sky-500/10 dark:text-sky-300 dark:group-hover:bg-sky-500/20"
    >
      <UIcon name="i-lucide-smartphone" class="h-[18px] w-[18px]" />
    </span>
    <span class="text-xs font-medium text-slate-600 dark:text-slate-300">下载 App</span>
  </NuxtLink>

  <!-- 登录/注册页：轻量文字链接，不抢表单的视觉重心 -->
  <NuxtLink
    v-else
    to="/download"
    class="mx-auto flex items-center gap-1.5 text-sm text-slate-400 transition hover:text-sky-600 dark:hover:text-sky-400"
  >
    <UIcon name="i-lucide-smartphone" class="h-4 w-4" />
    下载 Android App
  </NuxtLink>
</template>
