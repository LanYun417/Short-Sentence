<script setup lang="ts">
/**
 * 主内容区容器：承载路由页面，并提供页面进入动效与返回顶部入口。
 */
import { useTagsViewStore } from '@/store/modules/tagsView';

defineOptions({ name: 'AppMain' });

const tagsViewStore = useTagsViewStore();

/** keep-alive 缓存的组件名列表 */
const cachedViews = computed(() => tagsViewStore.cachedViews);
</script>

<template>
  <section class="app-main">
    <!--
      ⚠️ 这里刻意**不使用** <transition> 包裹 <keep-alive>。
      两者组合时，导航到「本次会话首次访问」的页面会卡住进入过渡：旧页面已移除、
      新页面永不挂载，内容区整块空白，刷新后才恢复。
      mode="out-in"、去掉 :key、把 cachedViews 提前写入，都无法根治；去掉 transition 后稳定。
      页面切换动效改由下方纯 CSS 的 page-in 动画承担（不依赖 vnode 过渡钩子）。
    -->
    <router-view v-slot="{ Component, route: currentRoute }">
      <keep-alive :include="cachedViews">
        <component :is="Component" :key="currentRoute.path" />
      </keep-alive>
    </router-view>
  </section>
</template>

<style scoped>
.app-main {
  min-height: 100%;
  padding: 16px;
}

/* 页面进入动效：只做「进入」的淡入 + 轻微上移，不参与 vnode 过渡，不会卡住路由切换 */
@keyframes page-in {
  from {
    opacity: 0;
    transform: translateX(-12px);
  }

  to {
    opacity: 1;
    transform: translateX(0);
  }
}

/* 只作用于页面根节点（子组件根元素会继承父级 scope id），不会波及页面内部元素 */

/* ⚠️ fill-mode 只能用 backwards，不能用 both/forwards：
   forwards 会把终态 transform: translateX(0) 永久留在页面根节点上，而 transform ≠ none
   的祖先会成为后代的 fixed 定位包含块——页面里的 el-dialog 遮罩（.el-overlay，
   position: fixed）没加 append-to-body 时定位基准就从视口变成了内容区，表现为
   「遮罩盖不住侧边栏/顶栏、弹窗在内容区居中并随页面滚动」。
   此前给弹窗补 append-to-body 只是症状级修补，根因在此。 */
.app-main > * {
  animation: page-in 0.22s ease backwards;
}

/* 响应式：窄屏收窄内边距，把宽度让给内容；超宽屏适当放大留白 */
@media (width <= 767px) {
  .app-main {
    padding: 12px;
  }
}

@media (width >= 1600px) {
  .app-main {
    padding: 20px 24px;
  }
}
</style>
