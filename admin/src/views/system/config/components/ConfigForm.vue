<script setup lang="ts">
/** 参数新增 / 编辑弹窗。模块职责：维护参数名称、键名（编辑时不可改）、参数值与备注。 */

import { ElMessage, ElMessageBox } from '@/utils/element';
import type { FormInstance, FormRules } from 'element-plus';
import { createConfigApi, getConfigDetailApi, updateConfigApi } from '@/api/config';
import BasicDialog from '@/components/BasicDialog/index.vue';
import type { ConfigUpsert } from '@/types/api';
import { fileLimitKind, logLimitUnit } from '../logLimits';

defineOptions({ name: 'ConfigForm' });

const props = defineProps<{
  /** 弹窗可见性 */
  modelValue: boolean;
  /** 编辑的参数 id（为空表示新增） */
  configId?: number;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void;
  (e: 'success'): void;
}>();

const formRef = ref<FormInstance>();
const submitting = ref(false);
const isEdit = ref(false);
const previousValue = ref('');

const defaultForm = (): ConfigUpsert => ({
  configName: '',
  configKey: '',
  configValue: '',
  remark: '',
});

const form = reactive<ConfigUpsert>(defaultForm());
const fileLimit = computed(() => fileLimitKind(form.configKey));
const unit = computed(() => logLimitUnit(form.configKey));

const rules: FormRules = {
  configName: [{ required: true, message: '请输入参数名称', trigger: 'blur' }],
  configKey: [
    { required: true, message: '请输入参数键名', trigger: 'blur' },
    {
      pattern: /^[a-zA-Z][a-zA-Z0-9._]{1,99}$/,
      message: '字母开头，2~100 位字母/数字/点/下划线',
      trigger: 'blur',
    },
  ],
  configValue: [
    {
      validator: (_rule, value: string, callback) => {
        if (unit.value && (!/^\d+$/.test(value.trim()) || Number(value) < 1 || Number(value) > 2_147_483_647)) {
          return callback(new Error('请输入 1 到 2147483647 之间的整数'));
        }
        callback();
      },
      trigger: 'blur',
    },
  ],
};

/** 重置表单 */
function resetForm(): void {
  previousValue.value = '';
  Object.assign(form, defaultForm());
  formRef.value?.clearValidate();
}

/** 加载参数详情 */
async function loadDetail(id: number): Promise<void> {
  const detail = await getConfigDetailApi(id);
  previousValue.value = detail.configValue;
  Object.assign(form, {
    configName: detail.configName,
    configKey: detail.configKey,
    configValue: detail.configValue,
    remark: detail.remark ?? '',
  });
}

watch(
  () => props.modelValue,
  async (visible) => {
    if (!visible) {
      return;
    }
    resetForm();
    isEdit.value = Boolean(props.configId);
    if (props.configId) {
      await loadDetail(props.configId);
    }
  },
);

/** 关闭弹窗 */
function handleClose(): void {
  emit('update:modelValue', false);
}

/** 提交 */
async function handleSubmit(): Promise<void> {
  if (!formRef.value) {
    return;
  }
  const valid = await formRef.value.validate().catch(() => false);
  if (!valid) {
    return;
  }
  submitting.value = true;
  try {
    if (isEdit.value && props.configId) {
      const { configKey: _configKey, ...rest } = form;
      // 下调日志上限会触发历史删除，先明确告知影响再执行
      if (unit.value && Number(rest.configValue) < Number(previousValue.value)) {
        const impact =
          fileLimit.value === 'total'
            ? '超限时将自动删除最旧的日志文件和压缩归档，删除后无法恢复。'
            : fileLimit.value === 'file'
              ? '后续写入将使用新上限，已有文件不会重新切分。'
              : '超出上限的旧日志会自动删除，删除后无法恢复。';
        try {
          await ElMessageBox.confirm(
            `${form.configName}将从 ${previousValue.value} ${unit.value} 下调至 ${Number(rest.configValue)} ${unit.value}。${impact}`,
            '确认下调日志保留上限？',
            { type: 'warning', confirmButtonText: '确认下调', cancelButtonText: '取消' },
          );
        } catch {
          return;
        }
      }
      await updateConfigApi(props.configId, fileLimit.value ? { ...rest, previousValue: previousValue.value } : rest);
      ElMessage.success('更新成功');
    } else {
      await createConfigApi({ ...form });
      ElMessage.success('新增成功');
    }
    emit('success');
    handleClose();
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <BasicDialog
    :model-value="modelValue"
    :title="isEdit ? '编辑参数' : '新增参数'"
    width="560px"
    :confirm-loading="submitting"
    @update:model-value="handleClose"
    @confirm="handleSubmit"
  >
    <el-form ref="formRef" :model="form" :rules="rules" label-width="90px">
      <el-form-item label="参数名称" prop="configName">
        <el-input v-model="form.configName" placeholder="请输入参数名称" />
      </el-form-item>
      <el-form-item label="参数键名" prop="configKey">
        <el-input v-model="form.configKey" :disabled="isEdit" placeholder="如 sys.page.watermark" />
      </el-form-item>
      <el-form-item :label="unit ? '保留上限' : '参数值'" prop="configValue">
        <el-input v-if="unit" v-model="form.configValue" inputmode="numeric" placeholder="请输入正整数">
          <template #append>{{ unit }}</template>
        </el-input>
        <el-input v-else v-model="form.configValue" type="textarea" :rows="2" placeholder="请输入参数值" />
      </el-form-item>
      <el-alert
        v-if="fileLimit"
        type="info"
        :closable="false"
        class="mb-4"
        title="文件容量统一设置。总容量不能小于单个文件上限，1024 MiB 等于 1 GiB。"
      />
      <el-form-item label="备注">
        <el-input v-model="form.remark" type="textarea" :rows="2" placeholder="请输入备注" />
      </el-form-item>
    </el-form>
  </BasicDialog>
</template>
