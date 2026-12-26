/**
 * 刷题会话（单卡状态机 + 后端交互）。
 *
 * 状态流转：loadNext → answering → submit → flipped → next → loadNext …
 * 翻转后的结果只保留到下一次 loadNext；达标后的今日进度由页面层消费 result.todayDone。
 */
import type { Ref } from 'vue';
import type { AnswerResult, FestivalBank, NextQuestion } from '~/types';
import { apiFetch, getToken } from '~/composables/useApi';

/** 本地持久化的难度偏好 key。 */
const DIFFICULTY_KEY = 'ss_difficulty';
/** 本地持久化的作答模式 key。 */
const MODE_KEY = 'ss_mode';
/** 难度档位（与后端 Sentence.difficulty 对齐）。 */
export const DIFFICULTIES = [
  { value: 1, label: '基础', icon: 'i-lucide-sprout' },
  { value: 2, label: '进阶', icon: 'i-lucide-trending-up' },
  { value: 3, label: '挑战', icon: 'i-lucide-flame' },
] as const;

/**
 * 难度取值（1 | 2 | 3）。
 * 从 DIFFICULTIES 派生而不是各处手写，避免「加了档位但某个筛选器还是老联合类型」。
 * USelect 的 v-model 会按 items 的字面量收窄，用 number 会被判宽。
 */
export type DifficultyLevel = (typeof DIFFICULTIES)[number]['value'];

/**
 * 作答模式（与后端 AnswerSentenceDto.mode 对齐）。
 * - input          ：自己敲出整句，经验全额
 * - assemble       ：点选打乱词块拼句，上手更轻，经验按约六成发放
 * - listen         ：盲听默写（只给发音，不给中文题干与配图），经验同默写
 * - listen_assemble：盲听选词（盲听题干 + 点选词块作答），经验按盲听约八成发放
 */
export type AnswerMode = 'input' | 'assemble' | 'listen' | 'listen_assemble';

/** 合法作答模式（持久化值校验用，含不单独占分段档位的 listen_assemble）。 */
const ALL_MODES: readonly AnswerMode[] = ['input', 'assemble', 'listen', 'listen_assemble'];

/** 是否为合法作答模式。 */
function isAnswerMode(value: string | null): value is AnswerMode {
  return value !== null && (ALL_MODES as readonly string[]).includes(value);
}

/**
 * 顶栏分段控件的模式选项（顺序即排列，默认档在首位）。
 * listen_assemble 是盲听下的「选词」作答方式，不单独占一档——由盲听块内的「输入 / 选词」切换。
 */
export const ANSWER_MODES = [
  { value: 'input', label: '输入', icon: 'i-lucide-keyboard' },
  { value: 'assemble', label: '拼词', icon: 'i-lucide-blocks' },
  { value: 'listen', label: '盲听', icon: 'i-lucide-headphones' },
] as const;

/** 读取难度偏好（Cookie 优先——SSR 也可读；其次 localStorage；缺省 2 进阶）。 */
function readDifficulty(cookieValue: number | null): number {
  const fromCookie = Number(cookieValue);
  if (fromCookie >= 1 && fromCookie <= 3) {
    return fromCookie;
  }
  if (typeof localStorage === 'undefined') {
    return 2;
  }
  const value = Number(localStorage.getItem(DIFFICULTY_KEY));
  return value >= 1 && value <= 3 ? value : 2;
}

/** 记住难度偏好：Cookie（SSR 抽题用）+ localStorage（客户端兜底）。 */
function persistDifficulty(cookieValue: Ref<number | null>, value: number): void {
  cookieValue.value = value;
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(DIFFICULTY_KEY, String(value));
  }
}

/** 读取作答模式偏好（Cookie 优先——SSR 与首屏渲染都要用；其次 localStorage）。 */
function readMode(cookieValue: string | null): AnswerMode {
  if (isAnswerMode(cookieValue)) {
    return cookieValue;
  }
  if (typeof localStorage === 'undefined') {
    return 'input';
  }
  const stored = localStorage.getItem(MODE_KEY);
  return isAnswerMode(stored) ? stored : 'input';
}

/** 记住作答模式：Cookie（SSR 抽题用）+ localStorage（客户端兜底）。 */
function persistMode(cookieValue: Ref<string | null>, value: AnswerMode): void {
  cookieValue.value = value;
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(MODE_KEY, value);
  }
}

/**
 * @param initialFestival 初始选中的节日题库（null = 日常混抽）。
 * @param initialCategory 初始选中的场景题库 id（null = 不限场景）。与 initialFestival 互斥，节日优先。
 *
 * 从题库页带 `?festival=元旦` / `?category=3` 直达时传入：让 SSR 与首屏状态一致——
 * 否则服务端已按该题库抽好题，页面却还显示「日常混抽」的状态，
 * 客户端还会因为状态对不上而白抽一次题（闪一下）。
 */
export function useQuestionSession(
  initialFestival: string | null = null,
  initialCategory: number | null = null,
  initialSource: 'review' | null = null,
) {
  // useCookie 必须在 setup/nuxt 上下文里创建（模块顶层没有实例会抛错）
  const difficultyCookie = useCookie<number | null>('ss_difficulty', {
    maxAge: 60 * 60 * 24 * 7,
    sameSite: 'lax',
  });
  const modeCookie = useCookie<string | null>('ss_mode', {
    maxAge: 60 * 60 * 24 * 7,
    sameSite: 'lax',
  });

  /** 当前题目 */
  const question = ref<NextQuestion | null>(null);
  /** 提交后的结果（翻转态） */
  const result = ref<AnswerResult | null>(null);
  /** 加载下一张中 */
  const loading = ref(false);
  /** 提交判定中 */
  const submitting = ref(false);
  /** 页面级错误（题目拉取失败等） */
  const errorMessage = ref('');
  /** 目标难度（本地持久化，随 next 请求下发；只影响新题，复习题仍按排期走） */
  const difficulty = ref<number>(readDifficulty(difficultyCookie.value));
  /** 作答模式（本地持久化；随 next 决定是否取词块，随 answer 上报用于经验计算） */
  const mode = ref<AnswerMode>(readMode(modeCookie.value));
  /** 当前选择的节日题库（null = 全部/日常混抽） */
  const festival = ref<string | null>(initialFestival);
  /** 当前选择的场景题库 id（null = 不限场景；与节日互斥，同时只锁一个范围） */
  const category = ref<number | null>(initialCategory);
  /**
   * 抽题来源：'review' = 只抽到期复习题（从「今日待复习」点进来），null = 日常混抽。
   * 与 festival/category 互斥——切进专项题库时清空，避免两个范围打架。
   */
  const source = ref<'review' | null>(initialSource);
  /** 可选的节日题库（只含有就绪题目的节日） */
  const festivals = ref<FestivalBank[]>([]);
  /**
   * 翻牌后提前抽好的下一题。
   * 用户读结果时把网络等待藏起来；切难度/题库/模式时丢弃，避免拿到旧范围的题。
   */
  const prefetched = ref<NextQuestion | null>(null);

  /** 当前抽题参数（loadNext 与预取共用，避免两处条件漂移）。 */
  function nextQuery(): Record<string, unknown> {
    return {
      // 纯复习不给难度：难度只作用于新题，复习题必须按间隔排期走
      difficulty: source.value === 'review' ? undefined : difficulty.value,
      festival: festival.value ?? undefined,
      categoryId: category.value ?? undefined,
      source: source.value ?? undefined,
    };
  }

  /** 清掉预取（范围/模式变了，旧题不能再用）。 */
  function clearPrefetch(): void {
    prefetched.value = null;
  }

  /** 提前拉下一题；失败静默，用户点「下一题」时仍走正常加载。 */
  async function prefetchNext(): Promise<void> {
    if (prefetched.value || loading.value) {
      return;
    }
    const forSentenceId = question.value?.sentenceId;
    try {
      const next = await apiFetch<NextQuestion>('/client/questions/next', { query: nextQuery() });
      // 用户可能已经切范围/换题，只有仍停在提交那一题时才收下
      if (question.value?.sentenceId === forSentenceId && !prefetched.value) {
        prefetched.value = next;
      }
    } catch {
      // 预取失败不打扰用户
    }
  }

  /** 拉取下一张卡（清空上一轮结果）；有预取时直接切换，不再等网络。 */
  async function loadNext(): Promise<void> {
    errorMessage.value = '';
    if (prefetched.value) {
      question.value = prefetched.value;
      prefetched.value = null;
      result.value = null;
      return;
    }
    loading.value = true;
    try {
      question.value = await apiFetch<NextQuestion>('/client/questions/next', {
        // festival / categoryId 为 undefined 时 ofetch 会自动省略该参数（走日常混抽）
        query: nextQuery(),
      });
      result.value = null;
    } catch (error) {
      errorMessage.value = error instanceof Error ? error.message : '题目加载失败';
    } finally {
      loading.value = false;
    }
  }

  /** 拉取可选节日题库（失败静默：不影响日常刷题）。 */
  async function loadFestivals(): Promise<void> {
    festivals.value = await apiFetch<FestivalBank[]>('/client/questions/festivals').catch(() => []);
  }

  /** 切换节日题库（null = 全部）：清掉场景限定，立刻按新范围抽一张。 */
  async function setFestival(name: string | null): Promise<void> {
    if (festival.value === name && category.value === null) {
      return;
    }
    festival.value = name;
    category.value = null;
    // 切进专项题库即退出复习模式：两个范围同时存在会让「只刷到期题」失去意义
    source.value = null;
    clearPrefetch();
    await loadNext();
  }

  /** 切换场景题库（null = 全部）：清掉节日限定，立刻按新范围抽一张。 */
  async function setCategory(id: number | null): Promise<void> {
    if (category.value === id) {
      return;
    }
    category.value = id;
    festival.value = null;
    source.value = null;
    clearPrefetch();
    await loadNext();
  }

  /** 退出复习模式，回到日常混抽（无到期题时给用户一条出路）。 */
  async function exitReview(): Promise<void> {
    if (source.value === null) {
      return;
    }
    source.value = null;
    clearPrefetch();
    await loadNext();
  }

  /** 切换难度：记住选择并立刻按新难度抽一张（中途切换也生效）。 */
  async function setDifficulty(value: number): Promise<void> {
    const next = Math.min(3, Math.max(1, value));
    difficulty.value = next;
    persistDifficulty(difficultyCookie, next);
    clearPrefetch();
    await loadNext();
  }

  /**
   * 切换作答模式：只记住偏好，**不重抽题**。
   * 词块由服务端随题**恒定下发**，因此切换后沿用当前题即可（与 App 端一致）。
   */
  function setMode(value: AnswerMode): void {
    if (mode.value === value) {
      return;
    }
    mode.value = value;
    persistMode(modeCookie, value);
  }

  /**
   * 用 SSR 预取的题目初始化（服务端已抽好卡，客户端直接展示，不再发一次请求）。
   * 仅在当前无题时生效，避免覆盖提交中途的状态。
   */
  function prefill(initial: NextQuestion): void {
    if (!question.value) {
      question.value = initial;
    }
  }

  /** 提交答案（成功后进入翻转态）。 */
  async function submit(answer: string): Promise<void> {
    if (!question.value || submitting.value) {
      return;
    }
    submitting.value = true;
    try {
      result.value = await apiFetch<AnswerResult>(`/client/questions/${question.value.sentenceId}/answer`, {
        method: 'POST',
        body: { userAnswer: answer, elapsedMs: 0, mode: mode.value },
      });
      // 结果展示期间预取下一题：点「下一题」直接出卡
      void prefetchNext();
    } catch (error) {
      errorMessage.value = error instanceof Error ? error.message : '提交失败';
    } finally {
      submitting.value = false;
    }
  }

  /** 收藏 / 取消收藏（后端 toggle 语义，返回最终状态）。 */
  async function toggleFavorite(): Promise<void> {
    if (!result.value) {
      return;
    }
    const sentenceId = result.value.sentenceId;
    try {
      const data = await apiFetch<{ favorited: boolean }>(`/client/questions/${sentenceId}/favorite`, {
        method: 'POST',
      });
      if (result.value?.sentenceId === sentenceId) {
        result.value.favorited = data.favorited;
      }
    } catch {
      // 收藏失败静默：不打断刷题节奏
    }
  }

  return {
    question,
    result,
    loading,
    submitting,
    errorMessage,
    difficulty,
    mode,
    festival,
    category,
    festivals,
    loadNext,
    loadFestivals,
    setDifficulty,
    setMode,
    setFestival,
    setCategory,
    source,
    exitReview,
    prefill,
    submit,
    toggleFavorite,
  };
}

/** 是否已登录（游客拦截用，避免 SSR 访问 localStorage）。 */
export function isLoggedIn(): boolean {
  return Boolean(getToken());
}
