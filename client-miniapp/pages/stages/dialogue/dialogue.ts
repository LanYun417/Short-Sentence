/**
 * 关卡对话（固定 5 选 1 玩法）。
 *
 * 规则（服务端权威，游玩时不调用 AI）：
 * - 每关 6~12 轮，每轮 NPC 说 1~2 句，玩家从 5 个预生成选项里选出正确回答；
 * - 选对推进下一轮，最后一轮选对即通关；
 * - 选错原地重选并累计错误，累计 3 次答错判闯关失败，需重新开始；
 * - 翻译开关走 `POST /:id/dialogue/translation`（后端为小程序留的 PATCH 别名），
 *   关掉翻译通关经验 +50%（服务端按作答时是否开着翻译判定）。
 */
import {
  answerStageOption,
  claimStage,
  endDialogue,
  setStageTranslation,
  startDialogue,
} from '../../../services/stage';
import type { StageDialogueView } from '../../../services/types';
import { isLoggedIn, sessionReady } from '../../../utils/auth';
import { haptic, showError, toast, toastSuccess } from '../../../utils/feedback';
import { goLogin } from '../../../utils/nav';

/** 一条聊天气泡（视图模型）。 */
interface Bubble {
  key: string;
  role: 'npc' | 'user';
  speaker: string;
  emoji: string;
  en: string;
  zh: string;
}

/** 一个候选回答（视图模型）。 */
interface OptionView {
  id: number;
  label: string;
  en: string;
  zh: string;
}

interface DialogueData {
  stageId: number;
  title: string;
  goal: string;
  intro: string;
  messages: Bubble[];
  options: OptionView[];
  showTranslation: boolean;
  turnCount: number;
  totalRounds: number;
  minTurns: number;
  maxTurns: number;
  wrongCount: number;
  maxWrong: number;
  wrongOptionId: number;
  wrongTip: string;
  submitting: boolean;
  loading: boolean;
  errorText: string;
  ended: boolean;
  cleared: boolean;
  failed: boolean;
  summary: string;
  highlights: string[];
  improvements: string[];
  anchor: string;
  claimTip: string;
  claimed: boolean;
}

interface DialogueCustom {
  stageId: number;
  /** 气泡 key 自增序号 */
  seq: number;
  /** speaker(nameEn) → 展示信息 */
  roleMap: Record<string, { emoji: string; label: string }>;
  load(restart: boolean): Promise<void>;
  applyView(view: StageDialogueView): void;
  toBubble(message: {
    role: 'npc' | 'user';
    speaker: string | null;
    contentEn: string;
    contentZh: string | null;
  }): Bubble;
  onPickOption(event: WechatMiniprogram.TouchEvent): Promise<void>;
  onToggleTranslation(): void;
  onEnd(): void;
  doEnd(): Promise<void>;
  onClaim(): Promise<void>;
  onRestart(): void;
  onBack(): void;
  onRetry(): void;
}

const OPTION_LABELS = ['A', 'B', 'C', 'D', 'E'];

Page<DialogueData, DialogueCustom>({
  data: {
    stageId: 0,
    title: '',
    goal: '',
    intro: '',
    messages: [],
    options: [],
    showTranslation: true,
    turnCount: 0,
    totalRounds: 0,
    minTurns: 0,
    maxTurns: 0,
    wrongCount: 0,
    maxWrong: 3,
    wrongOptionId: -1,
    wrongTip: '',
    submitting: false,
    loading: true,
    errorText: '',
    ended: false,
    cleared: false,
    failed: false,
    summary: '',
    highlights: [],
    improvements: [],
    anchor: '',
    claimTip: '',
    claimed: false,
  },

  stageId: 0,
  seq: 0,
  roleMap: {},

  async onLoad(options: Record<string, string | undefined>) {
    this.stageId = Number(options.id ?? 0);
    await sessionReady();
    if (!isLoggedIn()) {
      goLogin();
      return;
    }
    if (!this.stageId) {
      this.setData({ loading: false, errorText: '关卡不存在' });
      return;
    }
    await this.load(false);
  },

  /** 进入 / 重新开始一局。 */
  async load(restart: boolean) {
    this.setData({ loading: true, errorText: '', wrongOptionId: -1, wrongTip: '' });
    try {
      const view = await startDialogue(this.stageId, restart);
      this.applyView(view);
    } catch (error) {
      this.setData({ loading: false, errorText: '进入关卡失败，请稍后重试' });
      showError(error);
    }
  },

  /** 把服务端视图铺到页面。 */
  applyView(view: StageDialogueView) {
    const roleMap: Record<string, { emoji: string; label: string }> = {};
    view.roles.forEach((role) => {
      roleMap[role.nameEn] = { emoji: role.emoji || '💬', label: role.nameEn || role.name };
    });
    this.roleMap = roleMap;
    this.seq = 0;
    const messages = view.messages.map((message) => this.toBubble(message));
    const ended = view.status !== 'active';
    const round = !ended && view.currentRound ? view.currentRound : null;
    const options: OptionView[] = (round?.options ?? []).map((option, index) => ({
      id: option.id,
      label: OPTION_LABELS[index] ?? String(index + 1),
      en: option.en,
      zh: option.zh,
    }));
    this.setData({
      title: view.title,
      goal: view.goal,
      intro: view.intro,
      messages,
      options,
      showTranslation: view.showTranslation !== false,
      turnCount: view.turnCount,
      totalRounds: view.totalRounds ?? round?.total ?? 0,
      minTurns: view.minTurns,
      maxTurns: view.maxTurns,
      wrongCount: view.wrongCount ?? 0,
      maxWrong: view.maxWrong ?? 3,
      loading: false,
      ended,
      cleared: view.cleared,
      failed: view.status === 'failed',
      summary: view.summary || view.feedback?.summary || '',
      highlights: view.feedback?.highlights ?? [],
      improvements: view.feedback?.improvements ?? [],
      anchor: messages.length > 0 ? `m${messages.length - 1}` : '',
      claimed: false,
      claimTip: '',
    });
    wx.setNavigationBarTitle({ title: view.title || '闯关' });
  },

  /** 服务端消息 → 气泡。 */
  toBubble(message: {
    role: 'npc' | 'user';
    speaker: string | null;
    contentEn: string;
    contentZh: string | null;
  }): Bubble {
    const key = `b${this.seq}`;
    this.seq += 1;
    if (message.role === 'user') {
      return {
        key,
        role: 'user',
        speaker: '',
        emoji: '🧑',
        en: message.contentEn,
        zh: message.contentZh ?? '',
      };
    }
    const role = message.speaker ? this.roleMap[message.speaker] : undefined;
    return {
      key,
      role: 'npc',
      speaker: role?.label ?? message.speaker ?? '',
      emoji: role?.emoji ?? '💬',
      en: message.contentEn,
      zh: message.contentZh ?? '',
    };
  },

  /** 点选一个回答提交判题。 */
  async onPickOption(event: WechatMiniprogram.TouchEvent) {
    if (this.data.submitting || this.data.ended) {
      return;
    }
    const id = Number(event.currentTarget.dataset.id);
    if (!Number.isInteger(id)) {
      return;
    }
    this.setData({ submitting: true, wrongTip: '' });
    try {
      const result = await answerStageOption(this.stageId, id);
      this.applyView(result.view);
      if (!result.correct && !result.failed) {
        this.setData({
          wrongOptionId: id,
          wrongTip: `这个回答不太合适，再想想（已错 ${result.view.wrongCount ?? 0}/${result.view.maxWrong ?? 3}）`,
        });
        haptic('light');
      } else {
        this.setData({ wrongOptionId: -1, wrongTip: '' });
        if (result.failed) {
          toast('闯关失败，重新开始吧');
        } else if (result.view.cleared) {
          haptic('medium');
          toastSuccess('通关成功');
        }
      }
    } catch (error) {
      showError(error, '提交失败，请重试');
    } finally {
      this.setData({ submitting: false });
    }
  },

  /** 切换中文翻译显示，并持久化到会话（全程关翻译通关有加成）。 */
  onToggleTranslation() {
    const show = !this.data.showTranslation;
    this.setData({ showTranslation: show });
    void setStageTranslation(this.stageId, show).catch(() => {
      // 持久化失败不打断当前操作
    });
  },

  /** 主动放弃本关。 */
  onEnd() {
    wx.showModal({
      title: '放弃本关',
      content: '放弃后本局不计通关，可以重新开始。确定放弃？',
      confirmText: '放弃',
      success: (res) => {
        if (!res.confirm) {
          return;
        }
        void this.doEnd();
      },
    });
  },

  /** 真正结束。 */
  async doEnd() {
    try {
      const view = await endDialogue(this.stageId);
      this.applyView(view);
    } catch (error) {
      showError(error);
    }
  },

  /** 领取通关奖励。 */
  async onClaim() {
    if (this.data.claimed) {
      return;
    }
    try {
      const result = await claimStage(this.stageId);
      this.setData({
        claimed: true,
        claimTip: result.alreadyClaimed ? '奖励此前已领取' : `获得 ${result.xp} XP`,
      });
      if (!result.alreadyClaimed) {
        toastSuccess(`+${result.xp} XP`);
      }
    } catch (error) {
      showError(error);
    }
  },

  /** 重新开始一局。 */
  onRestart() {
    void this.load(true);
  },

  /** 返回：有栈就回上一页。 */
  onBack() {
    const pages = getCurrentPages();
    if (pages.length > 1) {
      wx.navigateBack();
      return;
    }
    wx.redirectTo({ url: '/pages/stages/index/index' });
  },

  /** 进入失败重试。 */
  onRetry() {
    void this.load(false);
  },
});
