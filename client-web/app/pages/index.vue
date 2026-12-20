<script setup lang="ts">
/**
 * 站点根路径 `/`：
 * - 未登录访客（含搜索引擎爬虫）→ 渲染可索引的产品落地页 LandingPage；
 * - 已登录用户 → 渲染刷题工作台 HomePractice（原首页逻辑，整份拆到组件里）。
 *
 * 为什么不再用 `middleware: ['auth']`：旧做法会把 `/` 302 到 /login，
 * 主域名对爬虫永远只有一张登录表单，等于放弃首页权重与收录。
 * 登录态以 Cookie 里的令牌为准（SSR 可读）：爬虫无 Cookie 恒拿落地页，
 * 登录用户刷新仍直出刷题页，不会先闪一张落地页。
 */
import { useAuthStore } from '~/stores/auth';

const auth = useAuthStore();

if (auth.loggedIn) {
  // 登录后的工作台是私有内容：noindex，避免与公开落地页抢同一 URL 的索引
  usePageSeo({
    title: '刷题',
    description: '看图学地道英语：看中文写英文，提交后翻卡对照。每天 20 句，间隔重复记得住。',
  });
} else {
  // 访客首屏：落地页，显式允许收录
  usePageSeo({
    title: '看图学英语的场景闪卡',
    description:
      '短句是一款看图学英语的场景闪卡应用：看中文默写或拼出英文，翻转对照场景配图，按遗忘曲线自动安排复习。每天 20 句，把地道英语短句装进长期记忆。',
    indexable: true,
    keywords: '英语学习,英语闪卡,背单词,看图学英语,英语口语,间隔重复,英语短句,每日一句',
  });
}
</script>

<template>
  <LandingPage v-if="!auth.loggedIn" />
  <HomePractice v-else />
</template>
