<script setup lang="ts">
/**
 * 后台自定义法务正文渲染（用户协议 / 隐私政策）。
 *
 * 约定：后台以**纯文本**维护，空行分段、段内保留换行；这里按空行拆段逐段渲染，
 * 不解析 HTML（后台参数可被有权限的运营修改，用 v-html 会引入 XSS 面）。
 * 正文为空时由调用方回落到内置协议页，本组件只负责非空正文。
 */
const props = defineProps<{ content: string }>();

/** 按空行分段（兼容 \r\n 与连续空行），段内单换行由 whitespace-pre-wrap 保留。 */
const paragraphs = computed(() =>
  props.content
    .replace(/\r\n/g, '\n')
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter(Boolean),
);
</script>

<template>
  <div class="mt-6 space-y-4 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
    <p v-for="(para, index) in paragraphs" :key="index" class="whitespace-pre-wrap">{{ para }}</p>
  </div>
</template>
