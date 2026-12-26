<script setup lang="ts">
/**
 * 代码生成器页。
 * 模块职责：选择数据表并填写模块名 / 业务名后，预览生成文件、下载 ZIP，或直接写入项目目录（同名文件需确认覆盖）。
 */

import BasicDialog from '@/components/BasicDialog/index.vue';
import { ElMessage, ElMessageBox } from '@/utils/element';
import type { AxiosError } from 'axios';
import {
  createGenCodeApi,
  downloadGenCodeApi,
  getGenTableDetailApi,
  getGenTablesApi,
  previewGenCodeApi,
} from '@/api/gen';
import { formatDateTime } from '@/utils/format';
import { downloadBlob } from '@/utils/download';
import type { GenColumn, GenConfig, GenCreateResult, GenFile, GenHtmlType, GenTable } from '@/api/gen';
import SearchForm from '@/components/SearchForm/index.vue';
import { useFillContentHeight } from '@/composables/useFillContentHeight';

defineOptions({ name: 'ToolGen' });

/** 可选的控件类型（与后端 GenHtmlType 一一对应） */
const htmlTypeOptions: Array<{ label: string; value: GenHtmlType }> = [
  { label: '输入框', value: 'input' },
  { label: '字典下拉', value: 'select' },
  { label: '树形父级', value: 'treeSelect' },
];

/** 窄屏（< 1024px）：左右两栏改为上下堆叠，避免右侧内容被挤压 */
const isNarrowScreen = useMediaQuery('(max-width: 1023px)');

/**
 * 宽屏下整页撑满内容区：根节点高度由 useFillContentHeight 实测（口径与 TablePage 一致），
 * 左右两栏各占高度、内部表格滚动；窄屏（< 1024px）回退为上下堆叠的自然高度。
 */
const { rootRef, rootHeight } = useFillContentHeight({
  minHeight: 560,
  enabled: computed(() => !isNarrowScreen.value),
});

/** 左右两侧的表格容器：宽屏时 flex-1，实测高度再喂给 el-table 的 height */
const tableWrapRef = ref<HTMLElement>();
const columnWrapRef = ref<HTMLElement>();
const { height: tableWrapHeight } = useElementSize(tableWrapRef);
const { height: columnWrapHeight } = useElementSize(columnWrapRef);

/** 数据表列表高度：宽屏吃满剩余高度；窄屏固定值，避免单页过长 */
const tableHeight = computed<number>(() =>
  isNarrowScreen.value ? 400 : Math.max(Math.floor(tableWrapHeight.value || 0), 240),
);
/** 字段列表高度：同上 */
const columnHeight = computed<number>(() =>
  isNarrowScreen.value ? 400 : Math.max(Math.floor(columnWrapHeight.value || 0), 240),
);

/** 表列表加载态 */
const tableLoading = ref(false);
/** 字段加载态 */
const columnLoading = ref(false);
/** 预览按钮加载态 */
const previewLoading = ref(false);
/** 下载按钮加载态 */
const downloadLoading = ref(false);
/** 生成到项目按钮加载态 */
const createLoading = ref(false);

/** 全部数据表 */
const tables = ref<GenTable[]>([]);
/** 搜索框关键字（未应用） */
const keyword = ref('');
/** 已应用的关键字（点击查询后生效） */
const appliedKeyword = ref('');
/** 当前选中的表 */
const currentTable = ref<GenTable | null>(null);
/** 当前表的字段 */
const columns = ref<GenColumn[]>([]);

/** 生成选项 */
const config = reactive<GenConfig>({
  tableName: '',
  moduleName: '',
  businessName: '',
  author: '',
  isTree: false,
});

/** 预览弹窗 */
const previewVisible = ref(false);
/** 预览文件列表 */
const previewFiles = ref<GenFile[]>([]);
/** 当前查看的文件路径 */
const activeFilePath = ref('');

/** 按表名 / 表注释过滤后的表列表（后端接口无查询参数，走前端过滤） */
const filteredTables = computed<GenTable[]>(() => {
  const key = appliedKeyword.value.trim().toLowerCase();
  if (!key) {
    return tables.value;
  }
  return tables.value.filter(
    (item) => item.tableName.toLowerCase().includes(key) || (item.tableComment ?? '').toLowerCase().includes(key),
  );
});

/** 当前查看的文件内容 */
const activeFileContent = computed<string>(() => {
  const file = previewFiles.value.find((item) => item.path === activeFilePath.value);
  return file ? file.content : '// 请选择左侧文件查看代码';
});

/** 模块名 / 业务名是否已填写（作者可空） */
const configReady = computed<boolean>(() => Boolean(config.tableName && config.moduleName && config.businessName));

/** 首字母大写 */
function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** 加载数据表列表 */
async function loadTables(): Promise<void> {
  tableLoading.value = true;
  try {
    tables.value = (await getGenTablesApi()) ?? [];
  } finally {
    tableLoading.value = false;
  }
}

/** 查询：应用关键字 */
function handleSearch(): void {
  appliedKeyword.value = keyword.value;
}

/** 重置：清空关键字 */
function handleReset(): void {
  keyword.value = '';
  appliedKeyword.value = '';
}

/**
 * 依据表名推导默认模块名 / 业务名。
 * 例：`sys_user` → 模块 `sys`、业务 `user`；`sys_user_role` → 模块 `sys`、业务 `userRole`。
 */
function fillConfigByTableName(tableName: string): void {
  const parts = tableName.split('_').filter((item) => item.length > 0);
  if (parts.length > 1) {
    config.moduleName = parts[0];
    config.businessName = parts[1] + parts.slice(2).map(capitalize).join('');
  } else {
    config.moduleName = 'system';
    config.businessName = parts.length === 1 ? parts[0] : '';
  }
}

/** 选中表：加载字段并填充默认生成选项 */
async function handleCurrentChange(row: GenTable | null): Promise<void> {
  if (!row || row.tableName === currentTable.value?.tableName) {
    return;
  }
  currentTable.value = row;
  config.tableName = row.tableName;
  config.isTree = false;
  fillConfigByTableName(row.tableName);
  columnLoading.value = true;
  try {
    const detail = await getGenTableDetailApi(row.tableName);
    columns.value = detail?.columns ?? [];
    // 后端会把 parent_id 之类推荐为「树形父级」；二者必须同时成立，故自动勾上「树形表」开关
    config.isTree = columns.value.some((item) => item.htmlType === 'treeSelect');
  } catch {
    columns.value = [];
  } finally {
    columnLoading.value = false;
  }
}

/**
 * 切换某字段的控件类型后的联动处理。
 * - 选「树形父级」：自动打开「树形表」开关（后端会校验二者同时成立）
 * - 选「字典下拉」：未填字典类型时给一个 `${业务名}_${字段名}` 的默认建议
 * - 切回「输入框」：清掉字典绑定，避免生成出无用的 useDict 调用
 * @param row 当前字段
 */
function handleHtmlTypeChange(row: GenColumn): void {
  if (row.htmlType === 'treeSelect') {
    config.isTree = true;
  }
  if (row.htmlType !== 'select') {
    row.dictType = '';
    return;
  }
  if (!row.dictType) {
    row.dictType = `${config.businessName.trim() || 'demo'}_${row.fieldName}`;
  }
}

/** 组装提交给后端的生成配置 */
function buildGenConfig(): GenConfig {
  const payload: GenConfig = {
    tableName: config.tableName,
    moduleName: config.moduleName.trim(),
    businessName: config.businessName.trim(),
  };
  const author = config.author?.trim();
  if (author) {
    payload.author = author;
  }
  if (config.isTree) {
    payload.isTree = true;
    const treeColumn = columns.value.find((item) => item.htmlType === 'treeSelect');
    if (treeColumn) {
      payload.treeParentField = treeColumn.fieldName;
    }
  }
  // 字段控件选项全量回传：后端按 columnName 合并到表结构探测结果上
  payload.columnOptions = columns.value.map((item) => ({
    columnName: item.columnName,
    htmlType: item.htmlType,
    dictType: item.dictType,
  }));
  return payload;
}

/** 校验生成选项，返回错误信息；通过返回空串 */
function validateConfig(): string {
  if (!config.tableName) {
    return '请先在左侧选择一张数据表';
  }
  if (!config.moduleName.trim()) {
    return '请填写模块名';
  }
  if (!config.businessName.trim()) {
    return '请填写业务名';
  }
  const treeColumns = columns.value.filter((item) => item.htmlType === 'treeSelect');
  if (config.isTree && treeColumns.length === 0) {
    return '已勾选「树形表」，但没有字段被设为「树形父级」';
  }
  if (!config.isTree && treeColumns.length > 0) {
    return '有字段被设为「树形父级」，请同时勾选「树形表」';
  }
  const missingDict = columns.value.find((item) => !item.isPk && item.htmlType === 'select' && !item.dictType.trim());
  if (missingDict) {
    return `字段「${missingDict.columnComment || missingDict.columnName}」选了「字典下拉」，请填写字典类型`;
  }
  return '';
}

/** 预览代码 */
async function handlePreview(): Promise<void> {
  const error = validateConfig();
  if (error) {
    ElMessage.warning(error);
    return;
  }
  previewLoading.value = true;
  try {
    const res = await previewGenCodeApi(buildGenConfig());
    previewFiles.value = res?.files ?? [];
    activeFilePath.value = previewFiles.value.length > 0 ? previewFiles.value[0].path : '';
    previewVisible.value = true;
  } finally {
    previewLoading.value = false;
  }
}

/** 下载 ZIP */
async function handleDownload(): Promise<void> {
  const error = validateConfig();
  if (error) {
    ElMessage.warning(error);
    return;
  }
  downloadLoading.value = true;
  try {
    const blob = await downloadGenCodeApi(buildGenConfig());
    // 后端异常时可能返回 JSON 错误体（而非 zip 二进制），这里做一次兜底识别
    if (blob && blob.type && blob.type.includes('application/json')) {
      const text = await blob.text();
      ElMessage.error(text || '下载失败，请稍后重试');
      return;
    }
    if (!blob) {
      ElMessage.error('下载失败，未获取到文件内容');
      return;
    }
    downloadBlob(blob, `${config.businessName.trim()}.zip`);
    ElMessage.success('代码已生成，下载已开始');
  } finally {
    downloadLoading.value = false;
  }
}

/** 展示生成结果与后续人工步骤 */
async function showCreateResult(result: GenCreateResult): Promise<void> {
  const lines = [
    `已写入 ${result.written.length} 个文件，自动接线：${result.injected.length > 0 ? result.injected.join('、') : '无'}`,
    '',
    ...result.manualSteps,
  ];
  await ElMessageBox.alert(lines.join('\n'), '生成成功', { customStyle: { whiteSpace: 'pre-line' } as never });
}

/**
 * 生成代码到项目目录。
 * 同名文件已存在时后端返回 409，此处弹确认框后携带 overwrite=true 重试。
 */
async function handleGenerate(overwrite = false): Promise<void> {
  const error = validateConfig();
  if (error) {
    ElMessage.warning(error);
    return;
  }
  createLoading.value = true;
  try {
    const result = await createGenCodeApi(buildGenConfig(), overwrite);
    await showCreateResult(result);
  } catch (e) {
    const status = (e as AxiosError)?.response?.status;
    if (status === 409) {
      const confirmed = await ElMessageBox.confirm(
        '检测到同名文件已存在，是否覆盖？覆盖后原文件内容将丢失。',
        '覆盖确认',
        { type: 'warning', confirmButtonText: '覆盖生成', cancelButtonText: '取消' },
      )
        .then(() => true)
        .catch(() => false);
      if (confirmed) {
        await handleGenerate(true);
      }
    }
    // 其它错误已由请求拦截器统一提示
  } finally {
    createLoading.value = false;
  }
}

/** 复制当前预览文件的内容 */
async function handleCopyCode(): Promise<void> {
  if (!activeFilePath.value) {
    return;
  }
  try {
    await navigator.clipboard.writeText(activeFileContent.value);
    ElMessage.success('代码已复制到剪贴板');
  } catch {
    ElMessage.warning('当前浏览器不支持自动复制，请手动选择复制');
  }
}

/** TS 类型标签配色 */
function tsTypeTag(tsType: string): 'success' | 'warning' | 'danger' | 'primary' {
  if (tsType === 'number') {
    return 'warning';
  }
  if (tsType === 'boolean') {
    return 'danger';
  }
  if (tsType === 'Date') {
    return 'primary';
  }
  return 'success';
}

onMounted(() => {
  void loadTables();
});
</script>

<template>
  <div ref="rootRef" class="gen-page flex flex-col" :style="rootHeight ? { height: `${rootHeight}px` } : undefined">
    <SearchForm class="shrink-0" @search="handleSearch" @reset="handleReset">
      <el-form-item label="表名/注释">
        <el-input
          v-model="keyword"
          placeholder="请输入表名或表注释"
          clearable
          style="width: 220px"
          @keyup.enter="handleSearch"
        />
      </el-form-item>
    </SearchForm>

    <div class="flex flex-col gap-3 lg:min-h-0 lg:flex-1 lg:flex-row">
      <!-- 左：数据表列表（宽屏时撑满高度、内部滚动） -->
      <el-card shadow="never" class="gen-card w-full lg:w-120 lg:flex-none">
        <div class="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-y-2">
          <span class="text-[15px] font-semibold text-ink">数据表（{{ filteredTables.length }}）</span>
          <el-button @click="loadTables">
            <template #icon><i class="bi bi-arrow-clockwise" /></template>刷新</el-button
          >
        </div>

        <div ref="tableWrapRef" class="min-h-0 lg:flex-1 lg:overflow-hidden">
          <el-table
            v-loading="tableLoading"
            :data="filteredTables"
            highlight-current-row
            :height="tableHeight"
            border
            @current-change="handleCurrentChange"
          >
            <el-table-column prop="tableName" label="表名" min-width="150" show-overflow-tooltip />
            <el-table-column prop="tableComment" label="注释" min-width="130" show-overflow-tooltip />
            <el-table-column prop="engine" label="引擎" width="90" align="center" />
            <el-table-column label="创建时间" width="170">
              <template #default="{ row }">{{ formatDateTime(row.createTime) }}</template>
            </el-table-column>
            <template #empty>
              <span class="text-[13px] text-muted">暂无数据表</span>
            </template>
          </el-table>
        </div>
      </el-card>

      <!-- 右：生成选项 + 字段列表（宽屏时撑满高度，字段表内部滚动） -->
      <el-card shadow="never" class="gen-card min-w-0 flex-1">
        <div class="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-y-2">
          <span class="text-[15px] font-semibold text-ink">
            生成配置
            <el-tag v-if="currentTable" size="small" type="info" class="ml-2">{{ currentTable.tableName }}</el-tag>
          </span>
          <div class="flex flex-wrap items-center gap-2">
            <el-button
              v-permission="'tool:gen:preview'"
              type="primary"
              plain
              :loading="previewLoading"
              :disabled="!currentTable"
              @click="handlePreview"
            >
              <template #icon><i class="bi bi-code-slash" /></template>
              预览代码
            </el-button>
            <el-button
              v-permission="'tool:gen:download'"
              type="success"
              :loading="downloadLoading"
              :disabled="!currentTable"
              @click="handleDownload"
            >
              <template #icon><i class="bi bi-download" /></template>
              下载 ZIP
            </el-button>
            <el-button
              v-permission="'tool:gen:create'"
              type="warning"
              :loading="createLoading"
              :disabled="!currentTable"
              @click="handleGenerate(false)"
            >
              <template #icon><i class="bi bi-magic" /></template>
              生成到项目
            </el-button>
          </div>
        </div>

        <el-form :inline="true" class="mb-1 shrink-0" @submit.prevent>
          <el-form-item label="模块名">
            <el-input
              v-model="config.moduleName"
              placeholder="如 system"
              clearable
              style="width: 160px"
              :disabled="!currentTable"
            />
          </el-form-item>
          <el-form-item label="业务名">
            <el-input
              v-model="config.businessName"
              placeholder="如 user"
              clearable
              style="width: 160px"
              :disabled="!currentTable"
            />
          </el-form-item>
          <el-form-item label="作者">
            <el-input
              v-model="config.author"
              placeholder="可留空"
              clearable
              style="width: 160px"
              :disabled="!currentTable"
            />
          </el-form-item>
          <el-form-item label="树形表">
            <el-switch v-model="config.isTree" :disabled="!currentTable" />
            <span class="ml-2 text-[13px] text-muted">列表返回整棵树、父级用树形选择、不生成分页</span>
          </el-form-item>
        </el-form>

        <el-alert
          v-if="!configReady"
          type="info"
          :closable="false"
          show-icon
          class="shrink-0"
          title="请先在左侧选择数据表，并填写模块名与业务名（作者可留空）"
        />

        <div ref="columnWrapRef" class="mt-3 min-h-0 lg:flex-1 lg:overflow-hidden">
          <el-table v-loading="columnLoading" border :data="columns" :height="columnHeight">
            <el-table-column prop="columnName" label="列名" min-width="140" show-overflow-tooltip />
            <el-table-column prop="fieldName" label="字段名" min-width="130" show-overflow-tooltip />
            <el-table-column prop="columnType" label="列类型" min-width="120" show-overflow-tooltip />
            <el-table-column label="TS 类型" width="100" align="center">
              <template #default="{ row }">
                <el-tag :type="tsTypeTag(row.tsType)" size="small">{{ row.tsType }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="控件" width="130">
              <template #default="{ row }">
                <el-select
                  v-model="row.htmlType"
                  size="small"
                  :disabled="row.isPk"
                  @change="handleHtmlTypeChange(row as GenColumn)"
                >
                  <el-option
                    v-for="item in htmlTypeOptions"
                    :key="item.value"
                    :label="item.label"
                    :value="item.value"
                  />
                </el-select>
              </template>
            </el-table-column>
            <el-table-column label="字典类型" min-width="170">
              <template #default="{ row }">
                <el-input
                  v-model="row.dictType"
                  size="small"
                  placeholder="如 sys_common_status"
                  :disabled="row.htmlType !== 'select'"
                />
              </template>
            </el-table-column>
            <el-table-column prop="columnComment" label="注释" min-width="140" show-overflow-tooltip />
            <el-table-column label="主键" width="80" align="center">
              <template #default="{ row }">
                <el-tag v-if="row.isPk" type="danger" size="small">主键</el-tag>
                <span v-else>-</span>
              </template>
            </el-table-column>
            <el-table-column label="必填" width="90" align="center">
              <template #default="{ row }">
                <el-tag :type="row.isNullable ? 'info' : 'warning'" size="small">
                  {{ row.isNullable ? '可选' : '必填' }}
                </el-tag>
              </template>
            </el-table-column>
            <template #empty>
              <el-empty v-if="!currentTable" description="请选择左侧数据表以查看字段" :image-size="80">
                <el-icon aria-hidden="true"><i class="bi bi-table" /></el-icon>
              </el-empty>
              <span v-else class="text-[13px] text-muted">该表暂无字段</span>
            </template>
          </el-table>
        </div>
      </el-card>
    </div>

    <!-- 代码预览弹窗：BasicDialog 统一响应式宽度（≤768px 自动压缩 98%），桌面端 70% -->
    <BasicDialog
      v-model="previewVisible"
      :title="`代码预览 - ${currentTable?.tableName ?? ''}`"
      width="70%"
      top="6vh"
      destroy-on-close
    >
      <div class="gen-preview">
        <div class="gen-preview-files">
          <div class="gen-preview-title">文件列表（{{ previewFiles.length }}）</div>
          <!-- 滚动交给 el-scrollbar，避免弹窗里出现原生滚动条 -->
          <el-scrollbar class="gen-preview-list">
            <div
              v-for="file in previewFiles"
              :key="file.path"
              class="gen-preview-item"
              :class="{ 'is-active': file.path === activeFilePath }"
              :title="file.path"
              @click="activeFilePath = file.path"
            >
              {{ file.path }}
            </div>
            <div v-if="previewFiles.length === 0" class="gen-preview-empty">未生成任何文件</div>
          </el-scrollbar>
        </div>
        <div class="gen-preview-code">
          <div class="gen-preview-title flex items-center justify-between">
            <span class="gen-preview-path">{{ activeFilePath || '未选择文件' }}</span>
            <el-button size="small" :disabled="!activeFilePath" @click="handleCopyCode">复制代码</el-button>
          </div>
          <el-scrollbar class="gen-preview-code-body">
            <pre class="gen-preview-content">{{ activeFileContent }}</pre>
          </el-scrollbar>
        </div>
      </div>
      <template #footer>
        <el-button @click="previewVisible = false">关闭</el-button>
      </template>
    </BasicDialog>
  </div>
</template>

<style scoped>
/* 宽屏两栏卡片：自身纵向 flex，body 接管剩余高度，内部表格才能吃到确定高度。
   （窄屏下这些声明无害，卡片仍按内容自然高度排布） */
.gen-card {
  display: flex;
  flex-direction: column;
}

/* stylelint-disable-next-line selector-pseudo-class-no-unknown -- Vue SFC 穿透卡片 body 以分配高度 */
.gen-card :deep(.el-card__body) {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
}

/* 预览弹窗：左侧文件列表 + 右侧代码。
   复杂嵌套 flex 布局 + 多处响应式断点，Tailwind 表达收益低，按规范 §3.5 保留 scoped 样式。 */
.gen-preview {
  display: flex;
  height: 60vh;
  border: 1px solid var(--el-border-color-light);
  border-radius: 4px;
}

.gen-preview-files {
  display: flex;
  flex: none;
  flex-direction: column;
  width: 280px;
  border-right: 1px solid var(--el-border-color-light);
}

.gen-preview-code {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
}

/* 移动端：预览弹窗改为上下布局（文件列表在上、代码在下），避免横向被挤压 */
@media (width <= 767px) {
  .gen-preview {
    flex-direction: column;
    height: 68vh;
  }

  .gen-preview-files {
    width: 100%;
    height: 40%;
    border-right: none;
    border-bottom: 1px solid var(--el-border-color-light);
  }

  .gen-preview-code {
    min-height: 0;
  }
}

.gen-preview-title {
  padding: 8px 12px;
  font-size: 13px;
  font-weight: 600;
  color: var(--el-text-color-secondary);
  border-bottom: 1px solid var(--el-border-color-light);
}

.gen-preview-path {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 列表与代码区的滚动都交给 el-scrollbar：flex 子项需 min-height: 0 才能正常收缩 */
.gen-preview-list {
  flex: 1;
  min-height: 0;
  padding: 4px 0;
}

.gen-preview-item {
  padding: 6px 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: Consolas, Monaco, 'Courier New', monospace;
  font-size: 12px;
  line-height: 1.5;
  color: var(--el-text-color-regular);
  white-space: nowrap;
  cursor: pointer;
}

.gen-preview-item:hover {
  background-color: var(--el-fill-color-light);
}

.gen-preview-item.is-active {
  color: var(--el-color-primary);
  background-color: var(--el-color-primary-light-9);
}

.gen-preview-empty {
  padding: 12px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

/* 代码区外层承载滚动与底色，pre 自身不再滚动 */
.gen-preview-code-body {
  flex: 1;
  min-height: 0;
  background-color: var(--el-fill-color-light);
}

.gen-preview-content {
  /* 不再自建滚动：长行溢出由外层 el-scrollbar 承接（pre 保持不换行默认值） */
  padding: 12px;
  margin: 0;
  font-family: Consolas, Monaco, 'Courier New', monospace;
  font-size: 12px;
  line-height: 1.6;
}
</style>
