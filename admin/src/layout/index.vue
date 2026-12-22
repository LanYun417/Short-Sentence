<script setup lang="ts">
/**
 * 后台整体布局：侧边栏 + 顶栏 + 标签页 + 主内容区，窄屏切换为抽屉。
 */
import { useAppStore } from '@/store/modules/app';
import Sidebar from './components/Sidebar/index.vue';
import Navbar from './components/Navbar/index.vue';
import TagsView from './components/TagsView/index.vue';
import AppMain from './components/AppMain.vue';

defineOptions({ name: 'Layout' });

const appStore = useAppStore();

/** 移动端断点：视口宽度 < 768px */
const isMobileQuery = useMediaQuery('(max-width: 767px)');

const sidebarWidth = computed(() => (appStore.sidebarCollapsed ? '64px' : '210px'));

// 同步断点到 store；跨越断点时关闭抽屉，避免桌面端残留遮罩
watch(
  isMobileQuery,
  (value) => {
    appStore.setMobile(value);
    appStore.setMobileDrawer(false);
  },
  { immediate: true },
);

/** 移动端点击遮罩关闭抽屉 */
function closeDrawer(): void {
  appStore.setMobileDrawer(false);
}
</script>

<template>
  <div class="layout-container flex" :class="{ 'is-mobile': appStore.isMobile }">
    <!-- 移动端侧边栏遮罩 -->
    <transition name="fade">
      <div v-if="appStore.isMobile && appStore.mobileDrawerOpen" class="layout-mask" @click="closeDrawer" />
    </transition>

    <!-- 侧边栏：桌面端固定宽度占位；移动端切换为悬浮抽屉 -->
    <aside
      class="layout-sidebar"
      :class="{ 'is-drawer': appStore.isMobile, 'is-open': appStore.mobileDrawerOpen }"
      :style="appStore.isMobile ? undefined : { width: sidebarWidth }"
    >
      <Sidebar />
    </aside>

    <div class="layout-body flex-1 flex flex-col">
      <header class="layout-header">
        <Navbar />
        <TagsView />
      </header>
      <main class="layout-content flex-1">
        <!-- 内容区滚动条：用 el-scrollbar 替代原生滚动条 -->
        <el-scrollbar class="content-scrollbar">
          <AppMain />
        </el-scrollbar>
        <!-- 返回顶部：作用于内容区滚动容器 -->
        <el-backtop target=".content-scrollbar .el-scrollbar__wrap" :right="24" :bottom="24" aria-label="返回顶部">
          <el-icon :size="18" class="backtop-rocket"><i class="bi bi-rocket-fill" /></el-icon>
        </el-backtop>
      </main>
    </div>
  </div>
</template>

<style scoped>
.layout-container {
  width: 100%;
  height: 100%;
}

.layout-sidebar {
  height: 100%;
  overflow: hidden;
  background-color: var(--el-bg-color);
  border-right: 1px solid var(--el-border-color-light);

  /* 桌面端：右侧柔和投影，与内容区分层 */
  box-shadow: 4px 0 12px rgb(0 0 0 / 8%);
  transition: width 0.28s;
}

.layout-body {
  height: 100%;
  overflow: hidden;
}

.layout-header {
  flex-shrink: 0;
  background-color: var(--el-bg-color);
}

/* 内容区：滚动交给 el-scrollbar，容器本身不再产生原生滚动条 */
.layout-content {
  flex: 1 1 auto;
  overflow: hidden;
  background-color: var(--el-bg-color-page);
}

.content-scrollbar {
  height: 100%;
}

/* 返回顶部：hover 变为主题色底 + 白色图标（EP 默认 hover 底色接近
 * 白色，若只把图标改白会“看起来消失”，故整体反转为实心主题色） */
.backtop-rocket {
  color: var(--el-color-primary);
  transition: color 0.2s ease;
}

.el-backtop {
  transition:
    background-color 0.2s ease,
    color 0.2s ease;
}

.el-backtop:hover {
  background-color: var(--el-color-primary);
}

.el-backtop:hover .backtop-rocket {
  color: var(--el-bg-color);
}

/* ---------- 移动端（< 768px）：侧边栏改为悬浮抽屉 ---------- */
.layout-mask {
  position: fixed;
  inset: 0;
  z-index: 1000;
  background-color: rgb(0 0 0 / 45%);
}

.layout-sidebar.is-drawer {
  position: fixed;
  top: 0;
  bottom: 0;
  left: 0;
  z-index: 1001;

  /* 关闭态必须彻底隐藏：仅靠 translateX 移出屏幕时元素仍会绘制，
     其 box-shadow（向右延伸 blur 宽度约 28px）与 border-right
     会残留在视口左缘形成暗带/细线；visibility 延迟到滑出动画结束后生效，
     保证关闭动画期间阴影可见 */
  visibility: hidden;
  width: 210px;

  /* 移动端抽屉：悬浮于内容之上，投影加强以突出层级 */
  box-shadow: 4px 0 24px rgb(0 0 0 / 18%);
  transform: translateX(-100%);
  transition:
    transform 0.28s ease,
    visibility 0s linear 0.28s;
}

.layout-sidebar.is-drawer.is-open {
  /* 打开时立即可见（visibility 不延迟），否则会等 0.28s 才出现 */
  visibility: visible;
  transform: translateX(0);
  transition:
    transform 0.28s ease,
    visibility 0s;
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.28s;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
