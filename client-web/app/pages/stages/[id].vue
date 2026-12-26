<script setup lang="ts">
/**
 * 情景闯关 · 固定选项对话页（路由 /stages/:id）。
 *
 * 玩法：每关 6~12 轮，每轮 NPC 说 1~2 句，玩家从 5 个预设回答里选 1 个正确回答
 * （全部由 AI 预先批量生成入库，游玩时不调用 AI）。
 * - 选对：推进到下一轮；最后一轮选对即通关；
 * - 选错：原地重选并累计错误，累计错满 3 次判闯关失败，需重新开始。
 * 翻译开关关掉后隐藏中文，通关经验 +50%（服务端按是否开着翻译作答判定）。
 */
import { computed, nextTick, onMounted, ref } from 'vue';
import { apiFetch } from '~/composables/useApi';
import AppScrollbar from '~/components/AppScrollbar.vue';
import type { StageAnswerResult, StageDialogue, StageDialogueMessage, StageRole } from '~/types';

definePageMeta({ middleware: ['auth'] });

usePageSeo({
  title: '场景对话',
  description: '进入一个真实场景，选出最合适的英文回答，用英语把一件事聊成。',
});

const route = useRoute();
const stageId = computed(() => Number(route.params.id));

const dialogue = ref<StageDialogue | null>(null);
const messages = ref<StageDialogueMessage[]>([]);
const loading = ref(true);
const submitting = ref(false);
const error = ref('');
/** 刚点错的选项 id（标红）与提示文案 */
const wrongOptionId = ref<number | null>(null);
const wrongTip = ref('');
const scroller = ref<InstanceType<typeof AppScrollbar> | null>(null);

/** 是否显示中文翻译（关掉后隐藏 NPC 台词与选项中文，通关经验 +50%）。 */
const showTranslation = ref(true);

const OPTION_LABELS = ['A', 'B', 'C', 'D', 'E'];

const ended = computed(() => (dialogue.value?.status ?? 'active') !== 'active');
const cleared = computed(() => dialogue.value?.cleared === true);
const failed = computed(() => dialogue.value?.status === 'failed');
const currentRound = computed(() => (ended.value ? null : (dialogue.value?.currentRound ?? null)));
const totalRounds = computed(() => dialogue.value?.totalRounds ?? 0);
const wrongCount = computed(() => dialogue.value?.wrongCount ?? 0);
const maxWrong = computed(() => dialogue.value?.maxWrong ?? 3);
const progressLabel = computed(() => {
  const total = totalRounds.value;
  const done = dialogue.value?.turnCount ?? 0;
  if (ended.value) return `共 ${total} 轮 · 完成 ${done} 轮`;
  return `第 ${Math.min(done + 1, total)} / ${total} 轮`;
});

/** 角色英文名 → 展示信息（模型偶尔写错 speaker 时回落到第一位角色）。 */
function roleOf(speaker: string | null): StageRole {
  const list = dialogue.value?.roles ?? [];
  return list.find((role) => role.nameEn === speaker) ?? list[0] ?? { nameEn: 'NPC', name: '对方', emoji: '💬' };
}

async function scrollToBottom(): Promise<void> {
  await nextTick();
  scroller.value?.scrollToEnd();
}

/** 切换翻译后持久化到会话（防作弊由服务端按「作答时是否开着翻译」判定，本地先乐观更新）。 */
async function persistTranslation(): Promise<void> {
  try {
    await apiFetch<{ showTranslation: boolean }>(`/client/stages/${stageId.value}/dialogue/translation`, {
      method: 'PATCH',
      body: { show: showTranslation.value },
    });
  } catch {
    // 持久化失败不阻断体验：下次切换会再同步
  }
}

/** 应用一份会话数据到页面状态。 */
function apply(view: StageDialogue): void {
  dialogue.value = view;
  messages.value = view.messages;
  showTranslation.value = view.showTranslation !== false;
  if (view.status !== 'active') {
    wrongOptionId.value = null;
    wrongTip.value = '';
  }
  void scrollToBottom();
}

/** 进入 / 重新开始一局。 */
async function start(restart = false): Promise<void> {
  loading.value = true;
  error.value = '';
  wrongOptionId.value = null;
  wrongTip.value = '';
  try {
    const view = await apiFetch<StageDialogue>(`/client/stages/${stageId.value}/dialogue`, {
      method: 'POST',
      body: { restart },
    });
    apply(view);
  } catch (e) {
    error.value = e instanceof Error ? e.message : '进入场景失败';
  } finally {
    loading.value = false;
  }
}

/** 选择一个回答提交判题。 */
async function choose(optionId: number): Promise<void> {
  if (submitting.value || loading.value || ended.value || !currentRound.value) return;
  submitting.value = true;
  error.value = '';
  try {
    const result = await apiFetch<StageAnswerResult>(`/client/stages/${stageId.value}/dialogue/answer`, {
      method: 'POST',
      body: { optionId },
    });
    if (!result.correct && !result.failed) {
      wrongOptionId.value = optionId;
      wrongTip.value = `这个回答在这里不太合适，再想想（已错 ${result.view.wrongCount ?? 0}/${result.view.maxWrong ?? 3}）`;
    } else {
      wrongOptionId.value = null;
      wrongTip.value = '';
    }
    apply(result.view);
  } catch (e) {
    error.value = e instanceof Error ? e.message : '提交失败，请重试';
  } finally {
    submitting.value = false;
  }
}

/** 主动放弃本关。 */
async function resign(): Promise<void> {
  if (submitting.value || ended.value) return;
  if (!window.confirm('确定放弃本关吗？本局进度不会保留。')) return;
  submitting.value = true;
  error.value = '';
  try {
    const view = await apiFetch<StageDialogue>(`/client/stages/${stageId.value}/dialogue/end`, { method: 'POST' });
    apply(view);
  } catch (e) {
    error.value = e instanceof Error ? e.message : '操作失败，请重试';
  } finally {
    submitting.value = false;
  }
}

/** 回到关卡地图。 */
function back(): void {
  void navigateTo('/stages');
}

onMounted(async () => {
  await start();
});
</script>

<template>
  <div class="mx-auto flex h-[calc(100dvh-8.5rem)] max-w-2xl flex-col px-4 pt-4 pb-2 md:h-[calc(100dvh-4rem)]">
    <!-- 场景信息 -->
    <header class="mb-3 shrink-0">
      <div class="flex items-center gap-2">
        <NuxtLink
          to="/stages"
          class="inline-flex items-center gap-0.5 text-xs font-medium text-slate-500 hover:text-sky-600 dark:text-slate-400"
        >
          <UIcon name="i-lucide-chevron-left" class="h-3.5 w-3.5" />
          关卡地图
        </NuxtLink>
        <div class="ml-auto flex items-center gap-2.5">
          <span class="text-[11px] text-slate-400 dark:text-slate-500">{{ progressLabel }}</span>
          <span
            class="rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums"
            :class="
              wrongCount >= maxWrong
                ? 'bg-rose-50 text-rose-600 dark:bg-rose-950/50 dark:text-rose-300'
                : 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-300'
            "
          >
            容错 {{ wrongCount }}/{{ maxWrong }}
          </span>
          <!-- 翻译开关：关掉后隐藏中文，通关经验 +50%（服务端按作答时是否开着翻译判定） -->
          <label
            class="flex cursor-pointer items-center gap-1 text-[11px] font-medium text-slate-500 dark:text-slate-400"
            :title="showTranslation ? '关闭后隐藏翻译，通关经验 +50%' : '开启后显示中文翻译'"
          >
            翻译
            <USwitch v-model="showTranslation" size="xs" :disabled="loading" @change="persistTranslation" />
          </label>
        </div>
      </div>
      <h1 v-if="dialogue" class="mt-1 text-lg font-bold text-slate-800 dark:text-slate-100">
        {{ dialogue.title }}
      </h1>
      <p v-if="dialogue" class="mt-0.5 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
        <span class="font-semibold text-sky-600 dark:text-sky-400">目标：</span>{{ dialogue.goal }}
      </p>
      <div v-if="dialogue" class="mt-2 flex flex-wrap gap-1.5">
        <span
          v-for="role in dialogue.roles"
          :key="role.nameEn"
          class="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 text-[11px] text-slate-600 ring-1 ring-slate-200/70 dark:bg-slate-900 dark:text-slate-300 dark:ring-slate-800"
        >
          <span aria-hidden="true">{{ role.emoji }}</span
          >{{ role.name }}
        </span>
        <span
          v-if="cleared"
          class="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300"
        >
          <UIcon name="i-lucide-check" class="h-3 w-3" />已通关
        </span>
      </div>
    </header>

    <!-- 消息区：用统一的悬浮滚动条，与主内容区一致 -->
    <AppScrollbar
      ref="scroller"
      class="min-h-0 flex-1 rounded-2xl bg-slate-50/70 ring-1 ring-slate-200/60 dark:bg-slate-950/40 dark:ring-slate-800/60"
      viewport-class="space-y-3 p-3"
    >
      <p v-if="loading" class="py-12 text-center text-sm text-slate-400">正在进入场景…</p>
      <p v-else-if="error && !messages.length" class="py-12 text-center text-sm text-rose-500">{{ error }}</p>

      <template v-for="item in messages" :key="item.id">
        <!-- 玩家选中的回答 -->
        <div v-if="item.role === 'user'" class="flex justify-end">
          <div
            class="max-w-[85%] rounded-2xl rounded-br-md bg-sky-600 px-3.5 py-2.5 text-sm leading-relaxed text-white shadow-sm"
          >
            <p>{{ item.contentEn }}</p>
            <p v-if="showTranslation && item.contentZh" class="mt-0.5 text-[11px] leading-relaxed text-white/75">
              {{ item.contentZh }}
            </p>
          </div>
        </div>
        <!-- NPC（多人场景按角色区分头像） -->
        <div v-else class="flex items-start gap-2">
          <span
            class="grid size-8 shrink-0 place-items-center rounded-xl bg-white text-base shadow-sm ring-1 ring-slate-200/70 dark:bg-slate-900 dark:ring-slate-800"
            aria-hidden="true"
          >
            {{ roleOf(item.speaker).emoji }}
          </span>
          <div class="max-w-[85%]">
            <p class="mb-1 text-[11px] font-medium text-slate-400 dark:text-slate-500">
              {{ roleOf(item.speaker).name }}
            </p>
            <div
              class="rounded-2xl rounded-tl-md bg-white px-3.5 py-2.5 text-sm leading-relaxed text-slate-800 shadow-sm ring-1 ring-slate-200/70 dark:bg-slate-900 dark:text-slate-100 dark:ring-slate-800"
            >
              <p>{{ item.contentEn }}</p>
              <p
                v-if="showTranslation && item.contentZh"
                class="mt-1 text-[11px] leading-relaxed text-slate-400 dark:text-slate-500"
              >
                {{ item.contentZh }}
              </p>
            </div>
          </div>
        </div>
      </template>

      <!-- 结束复盘 -->
      <div
        v-if="!loading && ended"
        class="mt-4 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200/70 dark:bg-slate-900 dark:ring-slate-800"
      >
        <div class="mb-2 flex items-center gap-2">
          <UIcon
            :name="cleared ? 'i-lucide-party-popper' : failed ? 'i-lucide-shield-alert' : 'i-lucide-message-square'"
            class="h-4 w-4"
            :class="cleared ? 'text-emerald-500' : failed ? 'text-rose-500' : 'text-sky-500'"
          />
          <h2 class="text-sm font-bold text-slate-800 dark:text-slate-100">
            {{ cleared ? '这一关，通关了' : failed ? '闯关失败' : '这一局先到这' }}
          </h2>
        </div>
        <p class="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
          {{
            dialogue?.summary ||
            (cleared
              ? '全部回答都选对了，目标达成。'
              : failed
                ? `累计答错 ${maxWrong} 次，需要重新开始这一关。`
                : '本局已结束，下次再来挑战。')
          }}
        </p>
        <div v-if="dialogue?.feedback" class="mt-3 grid gap-2 sm:grid-cols-2">
          <div class="rounded-xl bg-emerald-50/70 p-2.5 dark:bg-emerald-950/30">
            <p class="mb-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">做得好</p>
            <p
              v-for="(line, i) in dialogue.feedback.highlights"
              :key="`h${i}`"
              class="text-[11px] leading-relaxed text-slate-600 dark:text-slate-300"
            >
              · {{ line }}
            </p>
          </div>
          <div class="rounded-xl bg-amber-50/70 p-2.5 dark:bg-amber-950/30">
            <p class="mb-1 text-[11px] font-semibold text-amber-700 dark:text-amber-300">可以更好</p>
            <p
              v-for="(line, i) in dialogue.feedback.improvements"
              :key="`i${i}`"
              class="text-[11px] leading-relaxed text-slate-600 dark:text-slate-300"
            >
              · {{ line }}
            </p>
          </div>
        </div>
        <div class="mt-3 flex gap-2">
          <UButton size="xs" @click="start(true)">{{ cleared ? '再挑战一次' : '重新开始' }}</UButton>
          <UButton size="xs" color="neutral" variant="soft" @click="back">返回地图</UButton>
        </div>
      </div>
    </AppScrollbar>

    <!-- 选项区：固定 5 选 1，选错原地重选 -->
    <div v-if="!loading && !ended && currentRound" class="mt-3 shrink-0">
      <p v-if="error" class="mb-1.5 text-xs text-rose-500">{{ error }}</p>
      <p
        v-if="wrongTip"
        class="mb-2 rounded-xl bg-rose-50 px-3 py-1.5 text-xs text-rose-600 dark:bg-rose-950/40 dark:text-rose-300"
      >
        {{ wrongTip }}
      </p>
      <p class="mb-2 text-[11px] font-medium text-slate-400 dark:text-slate-500">选出最合适的回答：</p>
      <div class="grid gap-2" role="group" aria-label="候选回答">
        <button
          v-for="(option, index) in currentRound.options"
          :key="option.id"
          type="button"
          :disabled="submitting"
          class="flex w-full items-start gap-2.5 rounded-xl bg-white px-3 py-2.5 text-left text-sm leading-relaxed ring-1 transition active:scale-[0.99] disabled:opacity-60 dark:bg-slate-900"
          :class="
            wrongOptionId === option.id
              ? 'bg-rose-50/70 ring-rose-300 dark:bg-rose-950/30 dark:ring-rose-700'
              : 'ring-slate-200 hover:ring-sky-300 dark:ring-slate-800 dark:hover:ring-sky-700'
          "
          @click="choose(option.id)"
        >
          <span
            class="mt-0.5 grid size-5 shrink-0 place-items-center rounded-md text-[11px] font-bold"
            :class="
              wrongOptionId === option.id
                ? 'bg-rose-500 text-white'
                : 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-300'
            "
          >
            {{ OPTION_LABELS[index] ?? index + 1 }}
          </span>
          <span class="min-w-0 flex-1">
            <span class="block text-slate-800 dark:text-slate-100">{{ option.en }}</span>
            <span
              v-if="showTranslation && option.zh"
              class="mt-0.5 block text-[11px] text-slate-400 dark:text-slate-500"
            >
              {{ option.zh }}
            </span>
          </span>
        </button>
      </div>
      <div class="mt-2 flex items-center justify-between gap-2">
        <p class="text-[10px] leading-relaxed text-slate-400 dark:text-slate-500">
          <template v-if="showTranslation">关掉右上「翻译」通关经验 +50% · </template>
          选错可重选，累计错 {{ maxWrong }} 次本关失败
        </p>
        <button
          type="button"
          class="shrink-0 rounded-lg px-2 py-1 text-[11px] text-slate-400 transition hover:text-rose-500 disabled:opacity-50"
          :disabled="submitting"
          @click="resign"
        >
          放弃本关
        </button>
      </div>
    </div>
  </div>
</template>
