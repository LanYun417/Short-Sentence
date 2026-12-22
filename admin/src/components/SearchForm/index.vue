<script setup lang="ts">
/**
 * 列表页通用查询表单外壳：统一搜索与重置按钮布局及事件约定。
 */
defineOptions({ name: 'SearchForm' });

const emit = defineEmits<{
  (e: 'search'): void;
  (e: 'reset'): void;
}>();

/** 触发查询 */
function handleSearch(): void {
  emit('search');
}

/** 触发重置 */
function handleReset(): void {
  emit('reset');
}
</script>

<template>
  <div class="search-form">
    <el-form :inline="true" @submit.prevent>
      <div class="search-fields flex flex-wrap items-center gap-x-2">
        <slot />
        <!-- 高级筛选（如时间范围）：直接常显，不提供折叠 -->
        <slot name="advanced" />
        <el-form-item class="search-buttons">
          <el-button type="primary" @click="handleSearch">
            <template #icon><i class="bi bi-search" /></template>查询</el-button
          >
          <el-button @click="handleReset">
            <template #icon><i class="bi bi-arrow-clockwise" /></template>重置</el-button
          >
        </el-form-item>
      </div>
    </el-form>
  </div>
</template>
