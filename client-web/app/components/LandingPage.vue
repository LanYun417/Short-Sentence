<script setup lang="ts">
/**
 * 访客落地页（`/` 未登录时由 pages/index.vue 渲染）。
 *
 * 目的：把主域名 `/` 从「302 去登录页」变成一张**爬虫可读、可直接收录**的产品落地页。
 * 约束：
 * - 纯 SSR 友好：不碰 window/localStorage，不发起网络请求，首屏 HTML 即全部正文；
 * - 文案写实：只描述产品真实具备的功能（场景闪卡 / 默写与拼词 / 间隔重复 / AI 造句解析 /
 *   情景闯关 / 接龙 / 排行榜与成就），不编造用户数与评分；
 * - 内链完整：注册、登录、下载 App、隐私政策、用户协议都从页面直达（利于抓取权重流转）；
 * - 结构化数据：FAQPage 与页面可见的 <details> 问答逐字一致（富媒体摘要要求可见内容对应）。
 */
/** FAQ 问答：模板与 JSON-LD 共用同一份数据，避免两处文案漂移。 */
const FAQS = [
  {
    q: '短句是什么？免费吗？',
    a: '短句是一款看图学英语的场景闪卡应用，免费注册即可使用。网页端打开就能学，不需要先下载软件；也可以下载 Android App 在手机上练习。',
  },
  {
    q: '每天需要花多少时间？',
    a: '每天的目标是 20 句，每句只需看中文、写出或拼出英文再翻转对照，几分钟就能完成。碎片时间打开就学，学完即走。',
  },
  {
    q: '和普通背单词软件有什么不同？',
    a: '短句以完整句子和生活场景为单位：每道题都配 16:9 的场景插画，看画面记整句；答对答错都会被记录，按遗忘曲线自动安排间隔复习，而不是孤立地背单词。',
  },
  {
    q: '答错了怎么办？会一直重复出现吗？',
    a: '答错的句子会进入复习池并按 1、3、7、15、30 天的间隔重新出现；连续答对后间隔会逐步拉长。你还可以在「弱点词根」里看到错题归类的薄弱点，针对性补强。',
  },
  {
    q: '支持哪些设备？学习进度会同步吗？',
    a: '支持现代浏览器（手机与电脑）和 Android App；微信小程序同样可用。同一账号的收藏、打卡、复习进度与成就会在各端同步。',
  },
  {
    q: '不想用了，可以删除账号和数据吗？',
    a: '可以。登录后在个人中心即可发起账号注销；详细的收集范围与处理方式见《隐私政策》与《用户协议》。',
  },
] as const;

/** 页面级 FAQPage 结构化数据（与上方可见问答一致，孤立方可被 Google / 百度识别）。 */
useHead({
  script: [
    {
      type: 'application/ld+json',
      innerHTML: JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'FAQPage',
        inLanguage: 'zh-CN',
        mainEntity: FAQS.map((item) => ({
          '@type': 'Question',
          name: item.q,
          acceptedAnswer: { '@type': 'Answer', text: item.a },
        })),
      }),
    },
  ],
});

/** 页面顶部展示的四个事实数字（均有产品依据，非营销虚数）。 */
const FACTS = [
  { value: '20 句', label: '每日学习目标' },
  { value: '14 类', label: '生活场景闪卡' },
  { value: '5 轮', label: '间隔复习节奏' },
  { value: '0 元', label: '免费使用' },
] as const;

/** 学习流程三步。 */
const STEPS = [
  {
    icon: 'i-lucide-eye',
    title: '看中文，想英文',
    desc: '每道题先给中文句意和场景配图，先在心里组织出地道的英文表达。',
  },
  {
    icon: 'i-lucide-keyboard',
    title: '默写或拼词',
    desc: '支持键盘默写整句，也可以从打散词块里拼出句子；提交后即时判分，翻卡对照答案、音标与解析。',
  },
  {
    icon: 'i-lucide-refresh-cw',
    title: '交给间隔复习',
    desc: '答对的句子按 1、3、7、15、30 天自动回访，答错的进入复习池，按遗忘曲线帮你记得更牢。',
  },
] as const;

/** 功能特性网格。 */
const FEATURES = [
  {
    icon: 'i-lucide-images',
    title: '视觉场景闪卡',
    desc: '每题配 16:9 场景插画，画面与句子一起记忆，比孤立背单词更有画面感。',
  },
  {
    icon: 'i-lucide-blocks',
    title: '默写 + 拼词两种作答',
    desc: '看中文写英文，或用词块拼出整句，两种手感随时切换，判分严格按全等比对。',
  },
  {
    icon: 'i-lucide-brain',
    title: '间隔重复与记忆健康',
    desc: '按遗忘曲线排期，记忆健康卡片告诉你哪些句子快忘了、今天该复习什么。',
  },
  {
    icon: 'i-lucide-sparkles',
    title: 'AI 造句与题目解析',
    desc: '输入中文，流式生成地道英文和用法说明；答题后逐题讲解语法与词形，词根词缀一查就懂。',
  },
  {
    icon: 'i-lucide-map',
    title: '情景闯关',
    desc: '14 个生活场景关卡，四章剧情推进，在对话和剧本里用出来。',
  },
  {
    icon: 'i-lucide-messages-square',
    title: '句子接龙与每日 Boss',
    desc: '每天一道挑战题，和同学一起接龙造句、组队打卡，互相点赞督促。',
  },
  {
    icon: 'i-lucide-trophy',
    title: '打卡、排行榜与成就',
    desc: '连续打卡、XP、33 枚成就徽章与 7 种排行榜，让坚持看得见。',
  },
  {
    icon: 'i-lucide-smartphone',
    title: '多端同步',
    desc: '网页端即开即用，Android App 与微信小程序随时练，进度与账号同步。',
  },
] as const;
</script>

<template>
  <div class="mx-auto max-w-3xl px-4 py-6 md:py-10">
    <!-- ============ Hero ============ -->
    <section class="anim-in relative overflow-hidden rounded-3xl px-6 py-10 text-center md:px-10 md:py-14">
      <div
        class="anim-gradient absolute inset-0 bg-linear-to-br from-sky-500 via-indigo-500 to-violet-500 bg-size-[200%_200%]"
        aria-hidden="true"
      />
      <div
        class="anim-blob pointer-events-none absolute -right-12 -top-16 size-44 rounded-full bg-white/20 blur-2xl"
        aria-hidden="true"
      />
      <div
        class="anim-blob pointer-events-none absolute -bottom-16 -left-8 size-40 rounded-full bg-sky-200/25 blur-2xl"
        style="animation-delay: -6s"
        aria-hidden="true"
      />

      <div class="relative">
        <div class="relative mx-auto h-20 w-20 md:h-24 md:w-24">
          <div
            class="anim-breathe pointer-events-none absolute -inset-3 rounded-full bg-white/30 blur-2xl"
            aria-hidden="true"
          />
          <AppLogo class="relative h-full w-full drop-shadow-lg" />
        </div>

        <h1 class="mt-5 text-2xl font-bold text-white drop-shadow-sm md:text-4xl">看图学英语的场景闪卡</h1>
        <p class="mx-auto mt-3 max-w-lg text-sm leading-relaxed text-white/90 md:text-base">
          看中文，默写或拼出英文，翻转对照场景配图；间隔重复替你安排复习。<br class="hidden sm:block" />
          每天 20 句，几分钟把地道英语短句装进长期记忆。
        </p>

        <div class="mt-7 flex flex-wrap items-center justify-center gap-3">
          <NuxtLink
            to="/register"
            class="inline-flex items-center gap-2 rounded-full bg-white px-7 py-3 text-base font-semibold text-sky-600 shadow-lg shadow-sky-900/20 transition duration-200 hover:scale-[1.03] hover:bg-sky-50 active:scale-95"
          >
            <UIcon name="i-lucide-rocket" class="h-5 w-5" />
            免费注册开始学
          </NuxtLink>
          <NuxtLink
            to="/download"
            class="inline-flex items-center gap-2 rounded-full bg-white/15 px-6 py-3 text-base font-medium text-white ring-1 ring-white/40 backdrop-blur transition hover:bg-white/25 active:scale-95"
          >
            <UIcon name="i-lucide-download" class="h-5 w-5" />
            下载 Android App
          </NuxtLink>
        </div>
        <p class="mt-4 text-xs text-white/75">
          已有账号？
          <NuxtLink to="/login" class="font-medium underline underline-offset-2 hover:text-white">直接登录</NuxtLink>
        </p>
      </div>
    </section>

    <!-- ============ 事实数字 ============ -->
    <section
      class="anim-in mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4"
      aria-label="产品要点"
      style="animation-delay: 40ms"
    >
      <div
        v-for="fact in FACTS"
        :key="fact.label"
        class="rounded-2xl bg-white p-4 text-center shadow-sm ring-1 ring-slate-200/70 dark:bg-slate-900 dark:ring-slate-800/80"
      >
        <p class="text-xl font-bold text-slate-900 dark:text-slate-50">{{ fact.value }}</p>
        <p class="mt-1 text-xs text-slate-400">{{ fact.label }}</p>
      </div>
    </section>

    <!-- ============ 怎么学 ============ -->
    <section class="mt-10" aria-labelledby="how-title">
      <h2 id="how-title" class="text-xl font-bold text-slate-900 dark:text-slate-50 md:text-2xl">
        三步学会一句地道英语
      </h2>
      <p class="mt-2 text-sm leading-relaxed text-slate-500 dark:text-slate-400">
        不是选择题式的「认得」，而是主动回忆式的「写得出」。每一句都经过看懂、输出、复习三次强化。
      </p>
      <ol class="mt-5 grid gap-3 md:grid-cols-3">
        <li
          v-for="(step, i) in STEPS"
          :key="step.title"
          class="rounded-2xl bg-white p-5 shadow-sm ring-1 ring-slate-200/70 dark:bg-slate-900 dark:ring-slate-800/80"
        >
          <div class="flex items-center gap-2">
            <span
              class="grid size-7 shrink-0 place-items-center rounded-full bg-sky-50 text-xs font-bold text-sky-600 dark:bg-sky-500/15 dark:text-sky-300"
              >{{ i + 1 }}</span
            >
            <UIcon :name="step.icon" class="h-5 w-5 text-sky-500" />
            <h3 class="text-sm font-semibold text-slate-800 dark:text-slate-100">{{ step.title }}</h3>
          </div>
          <p class="mt-2.5 text-sm leading-relaxed text-slate-500 dark:text-slate-400">{{ step.desc }}</p>
        </li>
      </ol>
    </section>

    <!-- ============ 功能特性 ============ -->
    <section id="features" class="mt-10 scroll-mt-4" aria-labelledby="features-title">
      <h2 id="features-title" class="text-xl font-bold text-slate-900 dark:text-slate-50 md:text-2xl">
        它不只是背单词，而是一整套学习闭环
      </h2>
      <p class="mt-2 text-sm leading-relaxed text-slate-500 dark:text-slate-400">
        从场景闪卡到 AI 解析，再到闯关、接龙与成就激励，学、练、用、复习都在一个应用里完成。
      </p>
      <div class="mt-5 grid gap-3 sm:grid-cols-2">
        <article
          v-for="f in FEATURES"
          :key="f.title"
          class="flex gap-3 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200/70 transition-shadow hover:shadow-md hover:ring-sky-300/70 dark:bg-slate-900 dark:ring-slate-800/80 dark:hover:ring-sky-500/40"
        >
          <span
            class="grid size-10 shrink-0 place-items-center rounded-xl bg-sky-50 text-sky-600 dark:bg-sky-500/15 dark:text-sky-300"
          >
            <UIcon :name="f.icon" class="h-5 w-5" />
          </span>
          <div class="min-w-0">
            <h3 class="text-sm font-semibold text-slate-800 dark:text-slate-100">{{ f.title }}</h3>
            <p class="mt-1 text-sm leading-relaxed text-slate-500 dark:text-slate-400">{{ f.desc }}</p>
          </div>
        </article>
      </div>
    </section>

    <!-- ============ 常见问题 ============ -->
    <section id="faq" class="mt-10 scroll-mt-4" aria-labelledby="faq-title">
      <h2 id="faq-title" class="text-xl font-bold text-slate-900 dark:text-slate-50 md:text-2xl">常见问题</h2>
      <div class="mt-4 space-y-2.5">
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
    </section>

    <!-- ============ 底部 CTA ============ -->
    <section
      class="mt-10 rounded-3xl bg-linear-to-br from-sky-500 to-indigo-600 px-6 py-8 text-center text-white md:px-10"
    >
      <h2 class="text-xl font-bold md:text-2xl">现在开始，每天 20 句</h2>
      <p class="mx-auto mt-2 max-w-md text-sm text-white/85">
        免费注册，网页端即开即用；也可以下载 Android App，把碎片时间利用起来。
      </p>
      <div class="mt-5 flex flex-wrap items-center justify-center gap-3">
        <NuxtLink
          to="/register"
          class="inline-flex items-center gap-2 rounded-full bg-white px-6 py-2.5 text-sm font-semibold text-sky-600 shadow transition hover:scale-[1.03] hover:bg-sky-50 active:scale-95"
        >
          免费注册
        </NuxtLink>
        <NuxtLink
          to="/download"
          class="inline-flex items-center gap-1.5 rounded-full bg-white/15 px-6 py-2.5 text-sm font-medium text-white ring-1 ring-white/40 transition hover:bg-white/25 active:scale-95"
        >
          <UIcon name="i-lucide-download" class="h-4 w-4" />
          下载 App
        </NuxtLink>
      </div>
    </section>
  </div>
</template>
