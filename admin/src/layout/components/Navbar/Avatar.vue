<script setup lang="ts">
/**
 * 顶栏用户头像下拉：个人中心、修改密码、主题色、全屏与退出登录。
 */
import { ElMessageBox } from '@/utils/element';
// 注意：bi-layout-sidebar / bi-layout-sidebar-reverse 是「侧边栏折叠」的方向图标，
// 已被 Navbar 的侧边栏开关使用。全屏切换使用 bi-fullscreen（进入全屏）与
// bi-fullscreen-exit（退出全屏），避免与侧边栏开关图标混淆。
import { useUserStore } from '@/store/modules/user';
import { usePermissionStore } from '@/store/modules/permission';
import { useAppStore } from '@/store/modules/app';
import { useTheme } from '@/composables/useTheme';
import { applyPrimaryColor, DEFAULT_PRIMARY_COLOR } from '@/utils/theme';

defineOptions({ name: 'Avatar' });

const router = useRouter();
const userStore = useUserStore();
const permissionStore = usePermissionStore();
const appStore = useAppStore();
const { isDark, toggleTheme } = useTheme();

const avatar = computed(() => userStore.avatar);
const nickname = computed(() => userStore.nickname);

/** 主题色（双向绑定 app store） */
const primaryColor = computed({
  get: () => appStore.primaryColor,
  set: (value: string) => appStore.setPrimaryColor(value),
});

/** 跳转个人中心 */
function goProfile(): void {
  void router.push('/profile');
}

/** 退出登录 */
async function handleLogout(): Promise<void> {
  try {
    await ElMessageBox.confirm('确定要退出登录吗？', '提示', {
      confirmButtonText: '确定',
      cancelButtonText: '取消',
      type: 'warning',
    });
  } catch {
    return;
  }
  await userStore.logout();
  permissionStore.resetRoutes();
  void router.push('/login');
}

/** 切换全屏 */
function handleToggleFullscreen(): void {
  if (document.fullscreenElement) {
    void document.exitFullscreen();
    appStore.setFullscreen(false);
  } else {
    void document.documentElement.requestFullscreen();
    appStore.setFullscreen(true);
  }
}

/** 切换主题色：立即应用到 CSS 变量并持久化 */
function handlePrimaryColorChange(color: string | null): void {
  const value = color || DEFAULT_PRIMARY_COLOR;
  appStore.setPrimaryColor(value);
  applyPrimaryColor(value);
}
</script>

<template>
  <div class="navbar-avatar flex items-center gap-4">
    <el-tooltip :content="isDark ? '切换亮色' : '切换暗黑'" placement="bottom">
      <el-icon
        class="text-lg text-ink cursor-pointer"
        role="button"
        tabindex="0"
        :aria-label="isDark ? '切换亮色' : '切换暗黑'"
        @click="toggleTheme"
      >
        <i v-if="!isDark" class="bi bi-moon" />
        <i v-else class="bi bi-sun" />
      </el-icon>
    </el-tooltip>

    <el-tooltip :content="appStore.isFullscreen ? '退出全屏' : '全屏'" placement="bottom">
      <el-icon
        class="text-lg text-ink cursor-pointer"
        role="button"
        tabindex="0"
        :aria-label="appStore.isFullscreen ? '退出全屏' : '全屏'"
        @click="handleToggleFullscreen"
      >
        <i v-if="!appStore.isFullscreen" class="bi bi-fullscreen" />
        <i v-else class="bi bi-fullscreen-exit" />
      </el-icon>
    </el-tooltip>

    <el-tooltip content="主题色" placement="bottom">
      <!-- el-color-picker 根节点是组件（内部 ElTooltip），直接作为
           el-tooltip 的触发子节点会触发 Vue 的“运行时指令挂到
           非元素根”警告；包一层普通元素承载 forwardRef 指令。 -->
      <span class="inline-flex items-center">
        <el-color-picker v-model="primaryColor" size="small" class="align-middle" @change="handlePrimaryColorChange" />
      </span>
    </el-tooltip>

    <el-dropdown trigger="click">
      <div class="cursor-pointer outline-none flex items-center gap-2">
        <!-- shrink-0：头像是指定尺寸的 flex 子项，窄屏时必须禁止收缩，否则会被挤成椭圆 -->
        <el-avatar :size="32" class="shrink-0" :src="avatar">
          <el-icon aria-hidden="true"><i class="bi bi-person" /></el-icon>
        </el-avatar>
        <!-- 移动端隐藏昵称，把宽度让给图标与头像（isMobile = 视口 ≤767px） -->
        <span v-if="!appStore.isMobile" class="text-sm text-ink whitespace-nowrap">{{ nickname }}</span>
      </div>
      <template #dropdown>
        <el-dropdown-menu>
          <el-dropdown-item @click="goProfile"><i class="bi bi-person" /> 个人中心</el-dropdown-item>
          <el-dropdown-item divided @click="handleLogout"
            ><i class="bi bi-box-arrow-right" /> 退出登录
          </el-dropdown-item>
        </el-dropdown-menu>
      </template>
    </el-dropdown>
  </div>
</template>
