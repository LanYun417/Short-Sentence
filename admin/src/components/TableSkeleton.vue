<script setup lang="ts">
/**
 * 表格页骨架屏：首屏 / 刷新到空列表时替代“空白表格 + v-loading 小圈”。
 *
 * 只做**过渡态**：数据到达后由页面自行渲染真实 `el-card` + `el-table`。
 * 用组件而不是每个页面复制一段骨架：工具栏按钮数/表格行数可按页面传参调整。
 */
defineOptions({ name: 'TableSkeleton' });

interface Props {
  /** 骨架表格行数 */
  rows?: number;
  /** 右上角工具按钮数量（对应真实页面的刷新/导出等按钮） */
  actions?: number;
}

withDefaults(defineProps<Props>(), {
  rows: 8,
  actions: 3,
});
</script>

<template>
  <el-card shadow="never" class="table-page__card">
    <div class="table-page__toolbar mb-3 flex flex-wrap items-center justify-between gap-y-2">
      <el-skeleton-item variant="text" style="width: 200px; height: 22px" />
      <div class="flex flex-wrap items-center gap-2">
        <el-skeleton-item v-for="index in actions" :key="index" variant="button" style="width: 78px; height: 32px" />
      </div>
    </div>

    <el-skeleton :rows="rows" animated />

    <div class="mt-3 flex justify-end">
      <el-skeleton-item variant="button" style="width: 48px; height: 28px" />
    </div>
  </el-card>
</template>
