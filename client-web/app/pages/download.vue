<script setup lang="ts">
/**
 * 独立「下载 App」落地页（替代原先 profile / 登录页里的弹窗式下载入口）。
 *
 * - 用专属 `download` 布局，**脱离 default 应用外壳**（无顶栏导航、无移动端底部 Tab），
 *   是真正独立的全屏落地页；布局只保留品牌 + 主题切换的极简顶栏。
 * - 版本信息走公开接口 /client/app/latest（无需登录），SSR 预取让首屏直出最新版本，
 *   服务端无令牌也能取（与需登录的业务接口不同，这里不依赖 ss_token）。
 * - 安装包下载走专用接口 /api/client/app/download/:id——绕过 /static 防盗链并统计下载量。
 * - 公开页，显式 indexable（登录/注册之外少数可收录页）。
 */
import type { ApiEnvelope, LatestAppVersion } from '~/types';
import { apiFetch } from '~/composables/useApi';

definePageMeta({ layout: 'download' });

usePageSeo({
  title: '下载安卓 App',
  description:
    '下载短句 Android 安装包，把英语场景闪卡装进口袋：通勤路上也能刷两题、领取每日 AI 句签，学习进度与网页端同步。',
  indexable: true,
  keywords: '短句App,英语学习App,英语闪卡,背单词软件,Android英语应用,看图学英语',
});

const config = useRuntimeConfig();
const apiBase = import.meta.server ? config.apiInternalUrl : config.public.apiBaseUrl;

/** 最新上架版本（null = 后台还没发布过安装包）。SSR 预取 + 客户端兜底。 */
const { data: latest, pending } = await useAsyncData<LatestAppVersion | null>('ss:app-latest', async () => {
  try {
    const res = await $fetch<ApiEnvelope<LatestAppVersion | null>>(`${apiBase}/client/app/latest`, {
      retry: false,
      timeout: 8000,
    });
    return res.code === 200 ? res.data : null;
  } catch {
    return null;
  }
});

/** 客户端兜底：SSR 没拿到（网络抖动 / 内部地址不通）时再拉一次。 */
onMounted(() => {
  if (!latest.value && !pending.value) {
    void apiFetch<LatestAppVersion | null>('/client/app/latest')
      .then((data) => {
        latest.value = data;
      })
      .catch(() => undefined);
  }
});

/** 安装包下载地址（相对即可：同源部署直击 api，开发期由 devProxy 转发）。 */
const downloadUrl = computed(() => (latest.value ? `/api/client/app/download/${latest.value.id}` : '#'));

const canDownload = computed(() => !!latest.value);

function sizeText(bytes: number): string {
  return bytes > 0 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : '—';
}

function dateText(value: string): string {
  const date = new Date(value);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** 卖点。 */
const FEATURES = [
  { icon: 'i-lucide-headphones', title: '通勤刷题', desc: '碎片时间，随时随地刷两题' },
  { icon: 'i-lucide-sparkles', title: '每日句签', desc: 'AI 生成精美闪卡，3D 视差收藏' },
  { icon: 'i-lucide-refresh-cw', title: '间隔复习', desc: '科学记忆曲线，记得更牢' },
  { icon: 'i-lucide-bookmark', title: '离线收藏', desc: '喜欢的句子随身带' },
] as const;

/** 下载页 FAQ：模板 <details> 与 FAQPage 结构化数据共用同一份文案。 */
const FAQS = [
  {
    q: '短句 App 支持哪些设备？',
    a: '目前提供 Android 安装包（.apk），适用于主流 Android 手机；电脑和 iPhone 可以直接使用网页端，微信里也可以搜索小程序使用。',
  },
  {
    q: '下载和使用需要付费吗？',
    a: '不需要。短句免费使用，注册账号后即可开始刷题、复习、打卡并同步学习进度。',
  },
  {
    q: '安装时提示「禁止安装未知来源应用」怎么办？',
    a: '这是 Android 系统对浏览器下载安装包的默认安全提示。按页面上的安装指引，在设置里允许本次安装即可继续。',
  },
  {
    q: 'App 和网页端的数据同步吗？',
    a: '同步。同一账号在 Android App、网页端与微信小程序之间的学习进度、收藏、打卡与成就互通。',
  },
] as const;

/** 页面级结构化数据：MobileApplication（软件信息）+ FAQPage（常见问题富媒体摘要）。 */
const siteUrl = useAbsoluteUrl('/');
useHead(() => {
  const appUrl = latest.value ? new URL(`/api/client/app/download/${latest.value.id}`, siteUrl).toString() : siteUrl;
  return {
    script: [
      {
        type: 'application/ld+json',
        innerHTML: JSON.stringify({
          '@context': 'https://schema.org',
          '@graph': [
            {
              '@type': 'MobileApplication',
              name: '短句',
              operatingSystem: 'Android',
              applicationCategory: 'EducationalApplication',
              inLanguage: 'zh-CN',
              description: '看图学英语的场景闪卡应用：看中文默写或拼出英文，翻转对照场景配图，按遗忘曲线自动安排复习。',
              url: new URL('/download', siteUrl).toString(),
              ...(latest.value
                ? {
                    softwareVersion: latest.value.version,
                    datePublished: latest.value.publishedAt,
                    downloadUrl: appUrl,
                    installUrl: appUrl,
                  }
                : {}),
              offers: { '@type': 'Offer', price: '0', priceCurrency: 'CNY' },
            },
            {
              '@type': 'FAQPage',
              inLanguage: 'zh-CN',
              mainEntity: FAQS.map((item) => ({
                '@type': 'Question',
                name: item.q,
                acceptedAnswer: { '@type': 'Answer', text: item.a },
              })),
            },
          ],
        }),
      },
    ],
  };
});
</script>

<template>
  <div class="mx-auto max-w-2xl px-4 py-8 md:py-12">
    <!-- ============ Hero ============ -->
    <section class="anim-in relative overflow-hidden rounded-3xl px-6 py-10 text-center md:px-10 md:py-14">
      <!-- 渐变底：单独一层做缓慢流动，避免与入场动画的 animation 互相覆盖 -->
      <div
        class="anim-gradient absolute inset-0 bg-linear-to-br from-sky-500 via-indigo-500 to-violet-500 bg-size-[200%_200%]"
        aria-hidden="true"
      />
      <!-- 装饰光斑（缓慢漂移，不死板） -->
      <div class="anim-blob pointer-events-none absolute -right-12 -top-16 size-44 rounded-full bg-white/20 blur-2xl" />
      <div
        class="anim-blob pointer-events-none absolute -bottom-16 -left-8 size-40 rounded-full bg-sky-200/25 blur-2xl"
        style="animation-delay: -6s"
      />

      <div class="relative">
        <!-- Logo：呼吸光晕 + 缓慢上下浮动 -->
        <div class="relative mx-auto h-20 w-20 md:h-24 md:w-24">
          <div
            class="anim-breathe pointer-events-none absolute -inset-3 rounded-full bg-white/30 blur-2xl"
            aria-hidden="true"
          />
          <AppLogo class="relative h-full w-full drop-shadow-lg" />
        </div>

        <h1 class="mt-5 text-2xl font-bold text-white drop-shadow-sm md:text-3xl">把短句装进口袋</h1>
        <p class="mx-auto mt-2.5 max-w-sm text-sm text-white/85 md:text-base">
          通勤路上也能刷两题、领每日 AI 句签。<br class="hidden sm:block" />
          装到手机上，学习不挑场景。
        </p>

        <!-- 主 CTA -->
        <div class="mt-7 flex flex-col items-center gap-3">
          <a
            v-if="canDownload"
            :href="downloadUrl"
            download
            class="relative inline-flex items-center gap-2 overflow-hidden rounded-full bg-white px-7 py-3 text-base font-semibold text-sky-600 shadow-lg shadow-sky-900/20 transition duration-200 hover:scale-[1.03] hover:bg-sky-50 active:scale-95"
          >
            <!-- 流光：一道高光斜扫过按钮 -->
            <span
              class="anim-shine pointer-events-none absolute inset-y-0 left-0 w-1/3 bg-linear-to-r from-transparent via-sky-300/60 to-transparent"
              aria-hidden="true"
            />
            <UIcon name="i-lucide-download" class="relative h-5 w-5" />
            <span class="relative">下载 Android 安装包</span>
          </a>
          <div
            v-else
            class="inline-flex items-center gap-2 rounded-full bg-white/90 px-7 py-3 text-base font-semibold text-slate-400"
          >
            <UIcon name="i-lucide-hourglass" class="h-5 w-5" />
            安装包即将上线
          </div>
        </div>
      </div>
    </section>

    <!-- ============ 最新版本 ============ -->
    <section
      class="anim-in mt-5 rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200/70 transition-shadow hover:shadow-md hover:ring-sky-300/70 md:p-6 dark:bg-slate-900 dark:ring-slate-800/80 dark:hover:ring-sky-500/40"
      style="animation-delay: 60ms"
    >
      <div class="flex items-center gap-2 text-sm font-semibold text-slate-800 dark:text-slate-100">
        <UIcon name="i-lucide-package" class="h-4 w-4 text-sky-500" />
        最新版本
      </div>

      <div v-if="pending" class="mt-4 flex items-center gap-2 text-sm text-slate-400">
        <UIcon name="i-lucide-loader-circle" class="h-4 w-4 animate-spin" />
        正在获取版本信息…
      </div>

      <div v-else-if="!latest" class="mt-4 text-sm text-slate-400">暂未发布安装包，敬请期待。</div>

      <div v-else class="mt-4 space-y-3">
        <div class="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span class="text-2xl font-bold text-slate-900 dark:text-slate-50">v{{ latest.version }}</span>
          <span class="text-xs text-slate-400">
            {{ sizeText(latest.fileSize) }} · {{ dateText(latest.publishedAt) }} 更新
          </span>
          <UBadge v-if="latest.forceUpdate" color="warning" variant="subtle" size="sm">重要更新</UBadge>
        </div>

        <div
          v-if="latest.changelog"
          class="rounded-xl bg-slate-50 px-3 py-2.5 text-sm leading-relaxed whitespace-pre-wrap text-slate-600 dark:bg-slate-800/60 dark:text-slate-300"
        >
          {{ latest.changelog }}
        </div>
      </div>
    </section>

    <!-- ============ 安装指引（未知来源应用） ============ -->
    <section
      class="anim-in mt-5 rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200/70 transition-shadow hover:shadow-md hover:ring-sky-300/70 md:p-6 dark:bg-slate-900 dark:ring-slate-800/80 dark:hover:ring-sky-500/40"
      style="animation-delay: 90ms"
    >
      <div class="flex items-center gap-2 text-sm font-semibold text-slate-800 dark:text-slate-100">
        <UIcon name="i-lucide-shield-check" class="h-4 w-4 text-sky-500" />
        安装指引
      </div>
      <ol class="mt-4 space-y-3">
        <li class="flex gap-3 text-sm text-slate-600 dark:text-slate-300">
          <span
            class="grid size-6 shrink-0 place-items-center rounded-full bg-sky-50 text-xs font-semibold text-sky-600 dark:bg-sky-500/15 dark:text-sky-300"
            >1</span
          >
          <span class="pt-0.5">点击上方按钮下载安装包（<span class="font-medium">.apk</span> 文件）。</span>
        </li>
        <li class="flex gap-3 text-sm text-slate-600 dark:text-slate-300">
          <span
            class="grid size-6 shrink-0 place-items-center rounded-full bg-sky-50 text-xs font-semibold text-sky-600 dark:bg-sky-500/15 dark:text-sky-300"
            >2</span
          >
          <span class="pt-0.5">若系统提示「禁止安装未知来源应用」，点「设置」→ 允许本次安装（浏览器 / 短句）。</span>
        </li>
        <li class="flex gap-3 text-sm text-slate-600 dark:text-slate-300">
          <span
            class="grid size-6 shrink-0 place-items-center rounded-full bg-sky-50 text-xs font-semibold text-sky-600 dark:bg-sky-500/15 dark:text-sky-300"
            >3</span
          >
          <span class="pt-0.5">返回继续安装，打开 App 即可开始学习。</span>
        </li>
      </ol>
    </section>

    <!-- ============ 卖点 ============ -->
    <section class="mt-5 grid grid-cols-2 gap-3">
      <div
        v-for="(f, i) in FEATURES"
        :key="f.title"
        class="anim-in group rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200/70 transition-shadow hover:shadow-md hover:ring-sky-300/70 dark:bg-slate-900 dark:ring-slate-800/80 dark:hover:ring-sky-500/40"
        :style="{ animationDelay: `${120 + i * 60}ms` }"
      >
        <UIcon :name="f.icon" class="h-6 w-6 text-sky-500 transition-transform duration-300 group-hover:scale-110" />
        <p class="mt-2.5 text-sm font-semibold text-slate-800 dark:text-slate-100">{{ f.title }}</p>
        <p class="mt-1 text-xs leading-relaxed text-slate-400">{{ f.desc }}</p>
      </div>
    </section>

    <!-- ============ 常见问题（FAQPage 结构化数据对应可见内容） ============ -->
    <section class="anim-in mt-5" aria-labelledby="download-faq-title" style="animation-delay: 300ms">
      <h2 id="download-faq-title" class="px-1 text-base font-semibold text-slate-800 dark:text-slate-100">
        下载与安装常见问题
      </h2>
      <div class="mt-3 space-y-2.5">
        <details
          v-for="(item, i) in FAQS"
          :key="item.q"
          :open="i === 0"
          class="group rounded-2xl bg-white px-4 py-3 shadow-sm ring-1 ring-slate-200/70 dark:bg-slate-900 dark:ring-slate-800/80"
        >
          <summary
            class="flex cursor-pointer list-none items-center justify-between gap-3 text-sm font-medium text-slate-800 dark:text-slate-100"
          >
            {{ item.q }}
            <UIcon
              name="i-lucide-chevron-down"
              class="h-4 w-4 shrink-0 text-slate-400 transition-transform duration-200 group-open:rotate-180"
            />
          </summary>
          <p class="mt-2.5 text-sm leading-relaxed text-slate-500 dark:text-slate-400">{{ item.a }}</p>
        </details>
      </div>
      <p class="mt-3 px-1 text-xs text-slate-400">
        还没有账号？
        <NuxtLink to="/register" class="font-medium text-sky-600 hover:underline dark:text-sky-400">免费注册</NuxtLink>
        ，或在浏览器直接打开
        <NuxtLink to="/" class="font-medium text-sky-600 hover:underline dark:text-sky-400">网页版</NuxtLink>
        开始学习。
      </p>
    </section>
  </div>
</template>
