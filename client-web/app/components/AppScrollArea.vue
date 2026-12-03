<script setup lang="ts">
/**
 * AppScrollArea —— 页面主内容区滚动容器。
 *
 * 与 AppScrollbar / useOverlayScrollbar 共用同一套悬浮滚动条效果（客户端统一口径）：
 * 隐藏原生滚动条、自绘绝对定位细条、移入或滚动时淡入、可点击拖拽轨道。
 * 本组件额外负责：内容区撑满高度、普通跳转回顶 / 浏览器后退恢复位置、
 * 对外暴露 scrollToTop。
 */
import { useOverlayScrollbar } from '~/composables/useOverlayScrollbar';

const viewportRef = ref<HTMLElement | null>(null);
const trackRef = ref<HTMLElement | null>(null);
const route = useRoute();

const { scrollable, visible, thumbStyle, onScroll, onEnter, onLeave, onTrackPointerDown, scrollToStart } =
  useOverlayScrollbar(viewportRef, trackRef, { axis: 'y' });

/** 上一次滚动的实际位置（route watcher 里来不及再读 DOM，先记在内存里）。 */
let lastScrollTop = 0;
/** 本次路由变化是否来自浏览器前进/后退（popstate）。 */
let popNavigation = false;
/** 恢复滚动时的重试帧：数据异步到位后内容变高，才能滚到目标位置。 */
let restoreFrame = 0;

const SCROLL_KEY_PREFIX = 'ss:scroll:';

function scrollKey(path: string): string {
  return `${SCROLL_KEY_PREFIX}${path}`;
}

function readScroll(path: string): number {
  try {
    return Number(sessionStorage.getItem(scrollKey(path)) ?? 0) || 0;
  } catch {
    return 0;
  }
}

function saveScroll(path: string): void {
  if (!path) {
    return;
  }
  try {
    // 0 也要写：覆盖此前同一路径留下的旧位置，否则再次返回会被恢复到过期位置
    sessionStorage.setItem(scrollKey(path), String(lastScrollTop));
  } catch {
    // 隐私模式 / 存储已满：静默放弃，不影响正常浏览
  }
}

/**
 * 恢复到目标位置：刚切回页面时列表/SSR 区块可能还没撑开高度，
 * 一次 scrollTop 赋值会被浏览器夹到 0，因此连续几帧重试。
 */
function restoreScroll(path: string): void {
  cancelAnimationFrame(restoreFrame);
  const target = readScroll(path);
  if (!target) {
    if (viewportRef.value) viewportRef.value.scrollTop = 0;
    return;
  }
  let tries = 0;
  const tick = (): void => {
    const viewport = viewportRef.value;
    if (!viewport) {
      return;
    }
    viewport.scrollTop = target;
    tries += 1;
    // 已到位，或内容确实不够高（再等也没用）就停
    if (Math.abs(viewport.scrollTop - target) <= 2 || tries >= 20) {
      return;
    }
    restoreFrame = requestAnimationFrame(tick);
  };
  restoreFrame = requestAnimationFrame(tick);
}

/** 浏览器前进/后退：标记本次为 pop，路由切换后恢复位置，而不是回顶。 */
function onPopState(): void {
  popNavigation = true;
}

onMounted(() => {
  if (typeof history !== 'undefined') {
    history.scrollRestoration = 'manual';
  }
  window.addEventListener('popstate', onPopState);
});

onBeforeUnmount(() => {
  window.removeEventListener('popstate', onPopState);
  cancelAnimationFrame(restoreFrame);
});

// 路由切换：普通跳转回顶；浏览器前进/后退恢复上次位置
watch(
  () => route.fullPath,
  (toPath, fromPath) => {
    if (fromPath) {
      saveScroll(fromPath);
    }
    if (popNavigation) {
      popNavigation = false;
      lastScrollTop = readScroll(toPath);
      restoreScroll(toPath);
      return;
    }
    lastScrollTop = 0;
    if (viewportRef.value) viewportRef.value.scrollTop = 0;
  },
);

function onViewportScroll(): void {
  lastScrollTop = viewportRef.value?.scrollTop ?? 0;
  onScroll();
}

defineExpose({
  /** 平滑回到顶部。 */
  scrollToTop(): void {
    scrollToStart(true);
  },
});
</script>

<template>
  <div class="relative h-full overflow-hidden" @mouseenter="onEnter" @mouseleave="onLeave">
    <!-- 视口：原生滚动条由 .ss-viewport 隐藏，仅保留滚动能力 -->
    <div
      ref="viewportRef"
      class="ss-viewport h-full w-full overflow-y-auto overscroll-contain"
      @scroll.passive="onViewportScroll"
    >
      <slot />
    </div>

    <!-- 自绘滚动条：绝对定位悬浮、不占布局宽度；默认透明，移入 / 滚动中淡入 -->
    <div
      v-show="scrollable"
      ref="trackRef"
      class="absolute inset-y-1 right-1 z-10 w-1.5 touch-none rounded-full transition-opacity duration-200"
      :class="visible ? 'opacity-100' : 'opacity-0'"
      :style="{ pointerEvents: visible ? 'auto' : 'none' }"
      @pointerdown="onTrackPointerDown"
    >
      <div
        class="absolute w-full rounded-full bg-slate-400/45 transition-colors hover:bg-slate-500/70 dark:bg-slate-500/50 dark:hover:bg-slate-400/70"
        :style="thumbStyle"
      />
    </div>
  </div>
</template>
