/**
 * 情景闯关服务（关卡 = 场景分类，玩法 = 场景长对话）。
 *
 * 2026-11-09 改造：从「在该场景答对 N 句」改为 **AI 角色扮演长对话**。
 * - 每个关卡是一段场景：用户扮演 userRole，与 1~3 个 AI 角色围绕 goal 对话；
 * - 通关 = 聊够 minTurns 轮 **且** AI 判定目标达成；达到 maxTurns 仍未达成则结束但可重来；
 * - 解锁规则不变（每章首关默认解锁，章内顺序解锁），但**只认对话通关**
 *   （study_stage_progress.dialogueClearedAt）；旧版答对计数只作历史展示。
 * - 奖励幂等仍复用 GamifyService 的 `stage:{userId}:{categoryId}`。
 */
import { Injectable, Logger } from '@nestjs/common';
import { normalizeGeneratedImage } from '../../../common/ai/image-normalize.js';
import { isFestivalName } from '../../../common/calendar/festivals.js';
import { ImageGenApiProvider } from '../../../common/ai/image-gen.provider.js';
import { FileService } from '../../../common/file/file.service.js';
import { config } from '../../../common/config/config.js';
import {
  TextChatProvider,
  type StageDialogueHint,
  type StageDialogueReply,
  type StageDialogueSummary,
} from '../../../common/ai/text-chat.provider.js';
import {
  STAGE_MAX_ROUNDS,
  STAGE_MAX_WRONG,
  STAGE_MIN_ROUNDS,
  parseStageRounds,
  shuffledOptionOrder,
  validateStageRounds,
  type StageRound,
} from '../../../common/stage/stage-rounds.js';
import { withRetry } from '../../../common/ai/concurrency.js';
import type { StageStoryDraft } from '../../../common/ai/ai.types.js';
import { AppException } from '../../../common/exception/app.exception.js';
import { PrismaService } from '../../../prisma/prisma.service.js';
import { GamifyService } from '../gamify/gamify.service.js';
import {
  STAGE_COVER_STYLE_SUFFIX,
  STAGE_STORIES,
  type StageLine,
  type StageRole,
  type StageStory,
} from './stage-stories.js';

/** 场景角色（下发前端展示）。 */
export interface StageRoleView {
  nameEn: string;
  name: string;
  emoji: string;
}

/** 单关视图。 */
export interface StageView {
  /** 关卡 id（stage_story.id）：对话/领奖接口都用它 */
  id: number;
  /** 所属剧本 id */
  scriptId: number;
  /** 所属场景分类 id（统计/题库入口用） */
  categoryId: number;
  /** 场景分类名（旧客户端展示用） */
  name: string;
  nameEn: string | null;
  icon: string | null;
  title: string;
  intro: string;
  outro: string;
  /** 本关对话目标 */
  goal: string;
  /** 通关所需最少用户轮数 */
  minTurns: number;
  /** 硬上限轮数 */
  maxTurns: number;
  roles: StageRoleView[];
  rewardXp: number;
  /** 是否已通关（对话口径） */
  cleared: boolean;
  /** 是否已解锁 */
  unlocked: boolean;
  /** 奖励是否已领取 */
  claimed: boolean;
  /** 进度百分比（通关 100；进行中按轮数估算，封顶 90） */
  progress: number;
  /** 最近一次通关对话的轮数 */
  turns: number;
  /** 旧版「答对句数」（仅历史展示，不再决定通关） */
  legacyCorrectCount: number;
  /** @deprecated 兼容 Android 旧版关卡页：新口径下等于 minTurns */
  target: number;
  /** @deprecated 兼容 Android 旧版关卡页：新口径下等于当前会话轮数 */
  correctCount: number;
  /** @deprecated 兼容 Android 旧版关卡页 */
  answerCount: number;
  /** @deprecated 兼容 Android 旧版关卡页：该场景就绪题数 */
  bankCount: number;
  /** 进行中的会话 id（没有则 null） */
  activeSessionId: number | null;
}

/** 剧本视图（场景 → 剧本 → 关卡 的第二层）。 */
export interface StageScriptView {
  /** 剧本 id（stage_script.id） */
  id: number;
  /** 所属场景分类 id */
  categoryId: number;
  name: string;
  blurb: string;
  /** AI 生成的封面图 URL；未生成时为 null（前端回落渐变+图标） */
  coverUrl: string | null;
  /** 该剧本下可见关卡数 */
  stageCount: number;
  /** 我已通关的关卡数 */
  clearedCount: number;
  /** 该剧本是否全部通关 */
  completed: boolean;
}

/** 场景视图（顶层：场景分类 + 其下剧本/关卡汇总）。 */
export interface StageSceneView {
  id: number;
  name: string;
  nameEn: string | null;
  icon: string | null;
  /** 该场景下启用的剧本数 */
  scriptCount: number;
  /** 该场景下可见关卡数 */
  stageCount: number;
  /** 我已通关的关卡数 */
  clearedCount: number;
  /** 场景卡封面 = 第一个有封面的剧本封面（都没有则 null） */
  coverUrl: string | null;
}

/**
 * 章节视图（**兼容旧客户端**）。
 *
 * 重构后层级是 场景 → 剧本 → 关卡；旧版客户端仍把「剧本」当章节渲染，
 * 所以总览里继续下发 `chapters`，一个剧本 = 一个 chapter（key=`script-{id}`）。
 */
export interface StageChapterView {
  key: string;
  name: string;
  subtitle: string;
  /** AI 生成的封面图 URL；未生成时为 null（前端回落到渐变+emoji） */
  coverUrl: string | null;
  stages: StageView[];
  clearedCount: number;
  total: number;
}

/** 闯关总览。 */
export interface StageOverview {
  /** 顶层场景（新客户端地图首页用） */
  scenes: StageSceneView[];
  /** 剧本平铺（兼容旧客户端：一个剧本 = 一个 chapter） */
  chapters: StageChapterView[];
  clearedStages: number;
  totalStages: number;
  /** 已解锁但未通关的关卡数 */
  activeStages: number;
  /** 可领取奖励的关卡数 */
  claimable: number;
  /** 当前推荐关卡（第一个已解锁未通关；story id） */
  recommendedId: number | null;
}

/** 场景详情（场景 → 剧本列表）。 */
export interface StageSceneDetail {
  scene: StageSceneView;
  scripts: StageScriptView[];
}

/** 剧本详情（剧本 → 关卡列表）。 */
export interface StageScriptDetail {
  script: StageScriptView;
  /** 所属场景（展示用） */
  scene: Pick<StageSceneView, 'id' | 'name' | 'nameEn' | 'icon'>;
  stages: StageView[];
  clearedCount: number;
  total: number;
}

/** 一句对话消息。 */
export interface StageDialogueMessageView {
  id: number;
  role: 'npc' | 'user';
  speaker: string | null;
  contentEn: string;
  contentZh: string | null;
  createdAt: string;
}

/** 选项视图（id = 原始下标，用于作答判题；正确项不提前下发）。 */
export interface StageRoundOptionView {
  id: number;
  en: string;
  zh: string;
}

/** 一轮选项题视图。 */
export interface StageRoundView {
  /** 当前第几轮（0 起） */
  index: number;
  /** 总轮数 */
  total: number;
  /** 本轮 NPC 台词 */
  npc: Array<{ speaker: string; contentEn: string; contentZh: string }>;
  /** 本轮的 5 个选项（按会话确定性打乱顺序） */
  options: StageRoundOptionView[];
}

/** 选择一次回答的结果。 */
export interface StageAnswerResult {
  /** 是否选对 */
  correct: boolean;
  /** 是否因累计答错达到上限而闯关失败 */
  failed: boolean;
  /** 作答后的最新会话视图（含当前轮/失败/通关状态与复盘） */
  view: StageDialogueView;
}

/** 对话会话视图（进入关卡时返回）。 */
export interface StageDialogueView {
  sessionId: number;
  status: string;
  /** 玩法模式：choice = 固定 5 选 1（当前唯一玩法） */
  mode: 'choice';
  turnCount: number;
  goalReached: boolean;
  cleared: boolean;
  /** 总轮数（= 固定剧本轮数） */
  totalRounds: number;
  /** 本局累计答错次数 */
  wrongCount: number;
  /** 答错次数上限（达到即闯关失败） */
  maxWrong: number;
  /** 当前待作答的一轮（已结束/失败时为 null） */
  currentRound: StageRoundView | null;
  /** 当前是否显示中文翻译（用户偏好，刷新后回显） */
  showTranslation: boolean;
  /** 兼容字段（选项玩法不再下发动态短句，恒为空数组） */
  hints: StageDialogueHint[];
  title: string;
  intro: string;
  goal: string;
  minTurns: number;
  maxTurns: number;
  roles: StageRoleView[];
  messages: StageDialogueMessageView[];
  summary: string | null;
  feedback: StageDialogueSummary | null;
}

/** 一轮对话的结果。 */
export interface StageTurnResult {
  replies: StageDialogueReply[];
  turnCount: number;
  goalReached: boolean;
  ended: boolean;
  cleared: boolean;
  /** 本轮模型给出的候选英文短句（含中文，动态更新） */
  hints: StageDialogueHint[];
  summary: string | null;
  feedback: StageDialogueSummary | null;
}

/** 通关奖励的 XP 幂等键。 */
function claimKey(userId: number, categoryId: number): string {
  return `stage:${userId}:${categoryId}`;
}

/** 无翻译通关加成的 XP 幂等键（与基础奖励分开，避免重复领取时互相吞掉）。 */
function bonusKey(userId: number, categoryId: number): string {
  return `stage-bonus:${userId}:${categoryId}`;
}

/** 无翻译通关的额外经验比例（在基础奖励之上再加 50%）。 */
const NO_TRANSLATION_BONUS_RATIO = 0.5;

/** 从 DB 存的 JSON 字符串还原复盘（坏数据不影响会话读取）。 */
function parseFeedback(raw: string | null): StageDialogueSummary | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StageDialogueSummary;
    return typeof parsed.summary === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

@Injectable()
export class StageService {
  private readonly logger = new Logger(StageService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gamify: GamifyService,
    private readonly ai: TextChatProvider,
    private readonly imageGen: ImageGenApiProvider,
    private readonly fileService: FileService,
  ) {}

  /* ------------------------------ 地图组装（场景 → 剧本 → 关卡） ------------------------------ */

  /**
   * 一次性把地图所需数据捞齐并组装好：分类 / 剧本 / 关卡 / 我的进度 / 领奖 / 会话 / 题库数。
   * getStages、getScene、getScript 共用，避免三份重复查询。
   */
  private async buildMap(userId: number): Promise<{
    scenes: StageSceneView[];
    scripts: Array<StageScriptView & { stages: StageView[] }>;
    chapters: StageChapterView[];
    totals: {
      clearedStages: number;
      totalStages: number;
      activeStages: number;
      claimable: number;
      recommendedId: number | null;
    };
  }> {
    const uid = BigInt(userId);
    const [categories, scriptRows, storyRows, storyProgress, legacyProgress, claims, activeSessions, bankCounts] =
      await Promise.all([
        this.prisma.sentenceCategory.findMany({
          where: { status: 1 },
          orderBy: [{ sort: 'asc' }, { id: 'asc' }],
          // coverFileId：闯关场景自己的封面（AI 生成），没有时再回落「第一个剧本封面」
          select: { id: true, name: true, nameEn: true, icon: true, coverFileId: true },
        }),
        this.prisma.stageScript.findMany({ where: { status: 1 }, orderBy: [{ sort: 'asc' }, { id: 'asc' }] }),
        this.prisma.stageStory.findMany({ where: { status: 1 }, orderBy: [{ sort: 'asc' }, { id: 'asc' }] }),
        // 对话进度（按关卡）
        this.prisma.studyStageProgress.findMany({
          where: { userId: uid, storyId: { not: null } },
          select: { storyId: true, categoryId: true, dialogueClearedAt: true, dialogueTurns: true },
        }),
        // 旧版答题统计（按分类，storyId 为空）
        this.prisma.studyStageProgress.findMany({
          where: { userId: uid, storyId: null },
          select: { categoryId: true, correctCount: true },
        }),
        this.prisma.clientXpLog.findMany({
          where: { userId: uid, eventKey: { startsWith: `stage:${userId}:` } },
          select: { eventKey: true },
        }),
        this.prisma.stageDialogueSession.findMany({
          where: { userId: uid, status: 'active' },
          select: { id: true, storyId: true, turnCount: true },
        }),
        // 兼容 Android 旧版关卡页（按场景可刷题数决定是否显示「去练习」）
        this.prisma.sentence.groupBy({
          by: ['categoryId'],
          where: { status: 'ready', retiredAt: null, imageFileId: { gt: 0n } },
          _count: { _all: true },
        }),
      ]);

    const categoryById = new Map(
      categories.filter((row) => !isFestivalName(row.name)).map((row) => [String(row.id), row]),
    );
    const progressByStory = new Map(storyProgress.map((row) => [String(row.storyId), row]));
    const legacyByCategory = new Map(legacyProgress.map((row) => [String(row.categoryId), row.correctCount]));
    const claimedSet = new Set(claims.map((row) => row.eventKey));
    const activeByStory = new Map(activeSessions.map((row) => [String(row.storyId), row]));
    const bankByCategory = new Map(bankCounts.map((row) => [String(row.categoryId), row._count._all]));

    // 封面 URL（剧本 coverFileId → file 表）
    const coverByScript = new Map<string, string | null>();
    for (const script of scriptRows) {
      coverByScript.set(String(script.id), await this.coverUrlOf(script.coverFileId));
    }
    // 场景自己的封面（sentence_category.cover_file_id，AI 生成；节日分类不进地图，无冲突）
    const sceneCoverUrls = new Map<string, string | null>();
    for (const category of categories) {
      if (category.coverFileId > 0n) {
        sceneCoverUrls.set(String(category.id), await this.coverUrlOf(category.coverFileId));
      }
    }

    const storiesByScript = new Map<string, typeof storyRows>();
    for (const story of storyRows) {
      const key = String(story.scriptId);
      const list = storiesByScript.get(key) ?? [];
      list.push(story);
      storiesByScript.set(key, list);
    }

    let clearedStages = 0;
    let activeStages = 0;
    let claimable = 0;
    let recommendedId: number | null = null;

    const scripts: Array<StageScriptView & { stages: StageView[] }> = [];
    const chapters: StageChapterView[] = [];

    for (const script of scriptRows) {
      const category = categoryById.get(String(script.categoryId));
      // 分类被删/禁用/节日分类时跳过整个剧本，而不是造一个点不进去的空剧本
      if (!category) continue;
      const stories = storiesByScript.get(String(script.id)) ?? [];
      const stages: StageView[] = [];
      // 剧本内顺序解锁：上一关未通关，下一关锁住；每个剧本第一关默认解锁
      let previousCleared = true;

      for (const story of stories) {
        const storyId = Number(story.id);
        const progress = progressByStory.get(String(story.id));
        const active = activeByStory.get(String(story.id));
        const cleared = Boolean(progress?.dialogueClearedAt);
        const unlocked = previousCleared;
        const claimed = claimedSet.has(claimKey(userId, storyId));
        const turns = progress?.dialogueTurns ?? 0;
        // 固定剧本以实际轮数为准（minTurns 只是 6~12 区间的下限，可能小于剧本总轮数）
        const fixedRounds = Array.isArray(story.scriptRounds) ? story.scriptRounds.length : 0;
        const totalRounds = fixedRounds || story.minTurns;
        const progressPct = cleared ? 100 : Math.min(90, Math.round(((active?.turnCount ?? 0) / totalRounds) * 100));

        if (cleared) {
          clearedStages += 1;
        } else if (unlocked) {
          activeStages += 1;
          if (recommendedId === null) recommendedId = storyId;
        }
        if (cleared && !claimed) claimable += 1;

        stages.push({
          id: storyId,
          scriptId: Number(script.id),
          categoryId: Number(category.id),
          name: category.name,
          nameEn: category.nameEn,
          icon: category.icon,
          title: story.title,
          intro: story.intro,
          outro: story.outro,
          goal: story.goal,
          minTurns: story.minTurns,
          maxTurns: story.maxTurns,
          roles: this.rolesOf(story.roles),
          rewardXp: story.rewardXp,
          cleared,
          unlocked,
          claimed,
          progress: progressPct,
          turns,
          legacyCorrectCount: legacyByCategory.get(String(category.id)) ?? 0,
          // ↓ 兼容 Android 旧版关卡页（新口径把「句」换成「轮」）
          target: story.minTurns,
          correctCount: active?.turnCount ?? turns,
          answerCount: active?.turnCount ?? 0,
          bankCount: bankByCategory.get(String(category.id)) ?? 0,
          activeSessionId: active ? Number(active.id) : null,
        });
        previousCleared = cleared;
      }

      if (stages.length === 0) continue;
      const clearedCount = stages.filter((item) => item.cleared).length;
      const scriptView: StageScriptView & { stages: StageView[] } = {
        id: Number(script.id),
        categoryId: Number(category.id),
        name: script.name,
        blurb: script.blurb,
        coverUrl: coverByScript.get(String(script.id)) ?? null,
        stageCount: stages.length,
        clearedCount,
        completed: clearedCount === stages.length,
        stages,
      };
      scripts.push(scriptView);
      // 兼容旧客户端：一个剧本 = 一个 chapter
      chapters.push({
        key: `script-${script.id}`,
        name: script.name,
        subtitle: script.blurb,
        coverUrl: scriptView.coverUrl,
        stages,
        clearedCount,
        total: stages.length,
      });
    }

    // 场景汇总（按分类顺序输出，只保留有剧本的场景）
    const scenes: StageSceneView[] = [];
    for (const category of categories) {
      if (isFestivalName(category.name)) continue;
      const sceneScripts = scripts.filter((item) => item.categoryId === Number(category.id));
      if (sceneScripts.length === 0) continue;
      const stageCount = sceneScripts.reduce((sum, item) => sum + item.stageCount, 0);
      scenes.push({
        id: Number(category.id),
        name: category.name,
        nameEn: category.nameEn,
        icon: category.icon,
        scriptCount: sceneScripts.length,
        stageCount,
        clearedCount: sceneScripts.reduce((sum, item) => sum + item.clearedCount, 0),
        // 场景优先用自己的 AI 封面；没有才用第一个剧本的封面兜底
        coverUrl:
          sceneCoverUrls.get(String(category.id)) ?? sceneScripts.find((item) => item.coverUrl)?.coverUrl ?? null,
      });
    }

    return {
      scenes,
      scripts,
      chapters,
      totals: {
        clearedStages,
        totalStages: chapters.reduce((sum, item) => sum + item.total, 0),
        activeStages,
        claimable,
        recommendedId,
      },
    };
  }

  /** 闯关地图：场景 + 剧本（兼容 chapters）+ 我的对话进度。 */
  async getStages(userId: number): Promise<StageOverview> {
    const map = await this.buildMap(userId);
    return { scenes: map.scenes, chapters: map.chapters, ...map.totals };
  }

  /** 场景详情：该场景下的剧本列表。 */
  async getScene(userId: number, categoryId: number): Promise<StageSceneDetail> {
    const map = await this.buildMap(userId);
    const scene = map.scenes.find((item) => item.id === categoryId);
    if (!scene) throw AppException.notFound('场景不存在');
    return {
      scene,
      scripts: map.scripts.filter((item) => item.categoryId === categoryId).map(({ stages: _stages, ...view }) => view),
    };
  }

  /** 剧本详情：该剧本下的关卡列表（含解锁/进度）。 */
  async getScript(userId: number, scriptId: number): Promise<StageScriptDetail> {
    const map = await this.buildMap(userId);
    const script = map.scripts.find((item) => item.id === scriptId);
    if (!script) throw AppException.notFound('剧本不存在');
    const scene = map.scenes.find((item) => item.id === script.categoryId);
    return {
      script: (({ stages: _stages, ...view }) => view)(script),
      scene: {
        id: script.categoryId,
        name: scene?.name ?? '',
        nameEn: scene?.nameEn ?? null,
        icon: scene?.icon ?? null,
      },
      stages: script.stages,
      clearedCount: script.clearedCount,
      total: script.stageCount,
    };
  }

  /* ------------------------------ 剧本封面（AI 生图） ------------------------------ */

  /** 由文件 id 解析封面访问 URL（0/缺失返回 null）。 */
  private async coverUrlOf(fileId: bigint): Promise<string | null> {
    if (fileId <= 0n) return null;
    const file = await this.fileService.findById(Number(fileId));
    return file?.fileUrl ?? null;
  }

  /** 剧本封面生图提示词：场景 + 剧本名 + 统一风格后缀（硬性 no text）。 */
  private scriptCoverPrompt(sceneName: string, scriptName: string): string {
    return `A storybook illustration for an English-learning scenario story titled "${scriptName}", set in the everyday-life scene "${sceneName}", ${STAGE_COVER_STYLE_SUFFIX}`;
  }

  /**
   * 生成（或重新生成）某剧本封面：AI 生图 → 归一化尺寸转 webp → file 表落盘 → 回写 stage_script.cover_file_id。
   * @param regenerate 为 true 时即使已有封面也强制重生成
   */
  async generateScriptCover(scriptId: number, regenerate = false): Promise<{ scriptId: number; coverUrl: string }> {
    const script = await this.prisma.stageScript.findUnique({ where: { id: BigInt(scriptId) } });
    if (!script) throw AppException.notFound('剧本不存在');
    if (script.coverFileId > 0n && !regenerate) {
      const url = await this.coverUrlOf(script.coverFileId);
      if (url) return { scriptId, coverUrl: url };
      // file 记录已被删但封面引用还在：落下去重生成
      this.logger.warn(`[Stage] 剧本 ${scriptId} 的封面文件缺失，重新生成`);
    }
    const category = await this.prisma.sentenceCategory.findUnique({
      where: { id: script.categoryId },
      select: { name: true },
    });
    const prompt = this.scriptCoverPrompt(category?.name ?? 'daily life', script.name);
    const image = await withRetry(
      () =>
        this.imageGen.generate(prompt, {
          size: config.stage.coverSize,
          ratio: config.stage.coverRatio,
        }),
      { maxAttempts: 4, baseDelayMs: 5000, maxDelayMs: 30000 },
    );
    const webp = await normalizeGeneratedImage(image.buffer, {
      maxWidth: config.stage.coverMaxWidth,
      ratio: config.stage.coverRatio,
      quality: config.stage.coverQuality,
    });
    const saved = await this.fileService.save(`stage-script-cover-${scriptId}.webp`, 'image/webp', webp, null);
    const row = await this.prisma.stageScript.update({
      where: { id: script.id },
      data: { coverFileId: BigInt(saved.file.id) },
    });
    const coverUrl = (await this.coverUrlOf(row.coverFileId)) ?? saved.file.fileUrl;
    this.logger.log(`[Stage] 剧本 #${scriptId}「${script.name}」封面生成完成：${coverUrl}`);
    return { scriptId, coverUrl };
  }

  /**
   * 批量生成剧本封面（定时任务 / 后台按钮共用）：
   * - `force=false`：只补「还没有封面」的启用剧本，已有封面不覆盖（一键补全）；
   * - `force=true`：全部启用剧本强制重生成（批量重新生图，会覆盖已有图）。
   * 单个失败不影响其他剧本，结果里分 generated / skipped / failed 三档。
   */
  async batchGenerateScriptCovers(
    force: boolean,
  ): Promise<{ generated: number[]; skipped: number[]; failed: number[] }> {
    const scripts = await this.prisma.stageScript.findMany({
      where: { status: 1 },
      orderBy: [{ sort: 'asc' }, { id: 'asc' }],
      select: { id: true, coverFileId: true },
    });
    const generated: number[] = [];
    const skipped: number[] = [];
    const failed: number[] = [];
    for (const script of scripts) {
      if (!force && script.coverFileId > 0n) {
        skipped.push(Number(script.id));
        continue;
      }
      try {
        await this.generateScriptCover(Number(script.id), force);
        generated.push(Number(script.id));
      } catch (error) {
        failed.push(Number(script.id));
        this.logger.error(`[Stage] 剧本 #${script.id} 封面生成失败：${(error as Error).message}`);
      }
    }
    this.logger.log(
      `[Stage] 剧本封面批量生成完成（force=${force}）：新增 ${generated.length} 张，跳过 ${skipped.length} 张，失败 ${failed.length} 张`,
    );
    return { generated, skipped, failed };
  }

  /** 补齐缺失的剧本封面（定时任务用）：只生成「还没有封面」的启用剧本。 */
  async generateMissingScriptCovers(): Promise<{ generated: number[]; skipped: number[]; failed: number[] }> {
    return this.batchGenerateScriptCovers(false);
  }

  /** 批量重新生成全部启用剧本的封面（覆盖已有图，走足 AI 配额，谨慎使用）。 */
  async regenerateAllScriptCovers(): Promise<{ generated: number[]; skipped: number[]; failed: number[] }> {
    return this.batchGenerateScriptCovers(true);
  }

  /* ------------------------------ 剧本 / 关卡（stage_script / stage_story，后台可 CRUD） ------------------------------ */

  /**
   * 服务启动时用代码种子幂等回填：每个分类建一个「默认剧本」（已有同名则复用），
   * 剧本下已有任一关卡就跳过（不覆盖运营改动，也避免运营改名后被重复补种）。
   */
  async onModuleInit(): Promise<void> {
    const categories = await this.prisma.sentenceCategory.findMany({ select: { id: true, name: true } });
    const categoryByName = new Map(categories.map((row) => [row.name, row.id]));
    let createdScripts = 0;
    let createdStories = 0;

    for (const seed of STAGE_STORIES) {
      const categoryId = categoryByName.get(seed.category);
      if (!categoryId) continue;
      const scriptName = `${seed.category} · 默认剧本`;
      let script = await this.prisma.stageScript.findFirst({
        where: { categoryId, name: scriptName },
        select: { id: true },
      });
      if (!script) {
        script = await this.prisma.stageScript.create({
          data: { categoryId, name: scriptName, blurb: '从代码种子自动生成的默认剧本', sort: 0, status: 1 },
          select: { id: true },
        });
        createdScripts += 1;
      }
      // 该分类的默认剧本下已有任一关卡（运营已维护过）就不再补种——改名/改序都不受影响
      const exists = await this.prisma.stageStory.findFirst({ where: { scriptId: script.id }, select: { id: true } });
      if (exists) continue;
      await this.prisma.stageStory.create({
        data: {
          scriptId: script.id,
          title: seed.title,
          intro: seed.intro,
          outro: seed.outro,
          userRole: seed.userRole,
          setting: seed.setting,
          goal: seed.goal,
          minTurns: seed.minTurns,
          maxTurns: seed.maxTurns,
          target: seed.target,
          rewardXp: seed.rewardXp,
          roles: seed.roles as never,
          opening: seed.opening as never,
          starterHints: seed.starterHints as never,
          sort: 1,
        },
      });
      createdStories += 1;
    }
    if (createdScripts > 0 || createdStories > 0) {
      this.logger.log(`[Stage] 种子回填：新增剧本 ${createdScripts} 个、关卡 ${createdStories} 关`);
    }
  }

  /** 读取剧本（可按状态过滤），按 场景顺序 → 剧本 sort → id 排序。 */
  private async listScripts(status?: number): Promise<Array<StageScriptRow>> {
    const rows = await this.prisma.stageScript.findMany({ where: status === undefined ? {} : { status } });
    const categories = await this.prisma.sentenceCategory.findMany({
      select: { id: true, sort: true },
      orderBy: [{ sort: 'asc' }, { id: 'asc' }],
    });
    const categoryOrder = new Map(categories.map((row, index) => [String(row.id), index]));
    return rows.sort(
      (a, b) =>
        (categoryOrder.get(String(a.categoryId)) ?? 99) - (categoryOrder.get(String(b.categoryId)) ?? 99) ||
        a.sort - b.sort ||
        Number(a.id - b.id),
    );
  }

  /** 读取某剧本（或全部）的关卡，按 sort → id 排序。 */
  private async listStories(scriptId?: number, status?: number): Promise<Array<StageStoryRow>> {
    const rows = await this.prisma.stageStory.findMany({
      where: {
        ...(scriptId !== undefined ? { scriptId: BigInt(scriptId) } : {}),
        ...(status !== undefined ? { status } : {}),
      },
      orderBy: [{ sort: 'asc' }, { id: 'asc' }],
    });
    return rows;
  }

  /** stage_story 行 → 对话链路用的剧情结构（Json 字段做兜底解析，坏数据不炸整页）。 */
  private toStory(row: StageStoryRow): StageStory {
    const roles = Array.isArray(row.roles) ? (row.roles as unknown as StageRole[]) : [];
    const roleNames = new Set(roles.map((role) => role.nameEn));
    const checked = validateStageRounds(row.scriptRounds, roleNames);
    return {
      // 剧情结构里 chapter/category 已无业务含义（层级改由 script 承载），保留字段以兼容对话 prompt
      chapter: '',
      category: '',
      title: row.title,
      intro: row.intro,
      outro: row.outro,
      userRole: row.userRole,
      setting: row.setting,
      goal: row.goal,
      minTurns: row.minTurns,
      maxTurns: row.maxTurns,
      target: row.target,
      rewardXp: row.rewardXp,
      roles,
      opening: Array.isArray(row.opening) ? (row.opening as unknown as StageLine[]) : [],
      starterHints: Array.isArray(row.starterHints)
        ? (row.starterHints as unknown as Array<{ en: string; zh: string }>)
        : [],
      rounds: checked.ok ? checked.rounds : ([] as StageRound[]),
    };
  }

  /** 角色列表（只下发展示字段）。 */
  private rolesOf(raw: unknown): StageRoleView[] {
    if (!Array.isArray(raw)) return [];
    return (raw as unknown as StageRole[]).map((role) => ({ nameEn: role.nameEn, name: role.name, emoji: role.emoji }));
  }

  /** 按 storyId 取启用关卡（对话链路入口），顺带把所属剧本/场景带出来。 */
  private async storyOfId(storyId: number): Promise<{ story: StageStory; script: StageScriptRow } | undefined> {
    const row = await this.prisma.stageStory.findUnique({ where: { id: BigInt(storyId) } });
    if (!row || row.status !== 1) return undefined;
    const script = await this.prisma.stageScript.findUnique({ where: { id: row.scriptId } });
    if (!script || script.status !== 1) return undefined;
    return { story: this.toStory(row), script };
  }

  /** 校验并归一化关卡提交数据（新增/编辑共用）。返回可直接写库的 data。 */
  private async validateStoryInput(input: CreateStageStoryInput): Promise<Record<string, unknown>> {
    const script = await this.prisma.stageScript.findUnique({ where: { id: BigInt(input.scriptId) } });
    if (!script) throw AppException.badRequest(`剧本不存在：${input.scriptId}`);
    if (!Array.isArray(input.roles) || input.roles.length < 1 || input.roles.length > 3) {
      throw AppException.badRequest('出场角色需要 1~3 人');
    }
    const roleNames = new Set(input.roles.map((role) => role.nameEn));
    for (const role of input.roles) {
      if (!role.nameEn?.trim() || !role.name?.trim() || !role.persona?.trim()) {
        throw AppException.badRequest('角色的英文名/中文名/人设都不能为空');
      }
    }
    for (const line of input.opening ?? []) {
      if (!roleNames.has(line.speaker)) {
        throw AppException.badRequest(`开场白 speaker「${line.speaker}」不在出场角色里`);
      }
    }
    if (input.minTurns < STAGE_MIN_ROUNDS || input.minTurns > STAGE_MAX_ROUNDS) {
      throw AppException.badRequest(
        `每关固定 ${STAGE_MIN_ROUNDS}~${STAGE_MAX_ROUNDS} 轮：minTurns 需在 ${STAGE_MIN_ROUNDS}~${STAGE_MAX_ROUNDS} 之间`,
      );
    }
    if (input.maxTurns < input.minTurns || input.maxTurns > STAGE_MAX_ROUNDS) {
      throw AppException.badRequest(
        `每关固定 ${STAGE_MIN_ROUNDS}~${STAGE_MAX_ROUNDS} 轮：maxTurns 需 >= minTurns 且 <= ${STAGE_MAX_ROUNDS}`,
      );
    }
    if (input.rewardXp < 0 || input.rewardXp > 10000) throw AppException.badRequest('rewardXp 需在 0~10000 之间');
    return {
      scriptId: BigInt(input.scriptId),
      title: input.title.trim(),
      intro: input.intro.trim(),
      outro: input.outro.trim(),
      userRole: input.userRole.trim(),
      setting: input.setting.trim(),
      goal: input.goal.trim(),
      minTurns: input.minTurns,
      maxTurns: input.maxTurns,
      target: input.target ?? 5,
      rewardXp: input.rewardXp,
      roles: input.roles,
      opening: input.opening ?? [],
      starterHints: input.starterHints ?? [],
    };
  }

  /* ------------------------------ 后台：剧本 CRUD ------------------------------ */

  /** 后台-剧本列表（含停用，附场景名/封面/关卡数与参与统计）。 */
  async adminScripts(): Promise<StageScriptAdminItem[]> {
    const [scripts, categories, storyRows, sessionCounts] = await Promise.all([
      this.listScripts(),
      this.prisma.sentenceCategory.findMany({ select: { id: true, name: true } }),
      this.prisma.stageStory.findMany({ select: { id: true, scriptId: true, status: true } }),
      this.prisma.stageDialogueSession.groupBy({ by: ['storyId'], _count: { _all: true } }),
    ]);
    const categoryNameOf = new Map(categories.map((row) => [String(row.id), row.name]));
    const sessionOf = new Map(sessionCounts.map((row) => [String(row.storyId), row._count._all]));
    const storiesOfScript = new Map<string, Array<{ id: bigint; status: number }>>();
    for (const story of storyRows) {
      const key = String(story.scriptId);
      const list = storiesOfScript.get(key) ?? [];
      list.push(story);
      storiesOfScript.set(key, list);
    }
    const items: StageScriptAdminItem[] = [];
    for (const script of scripts) {
      const stories = storiesOfScript.get(String(script.id)) ?? [];
      items.push({
        id: Number(script.id),
        categoryId: Number(script.categoryId),
        categoryName: categoryNameOf.get(String(script.categoryId)) ?? '（分类已删除）',
        name: script.name,
        blurb: script.blurb,
        coverUrl: await this.coverUrlOf(script.coverFileId),
        sort: script.sort,
        status: script.status,
        stageCount: stories.length,
        enabledStageCount: stories.filter((row) => row.status === 1).length,
        sessionCount: stories.reduce((sum, row) => sum + (sessionOf.get(String(row.id)) ?? 0), 0),
        createdAt: script.createdAt.toISOString(),
      });
    }
    return items;
  }

  /** 后台-新增剧本：场景必须存在且启用，落到该场景 sort 末尾。 */
  async createScript(input: CreateStageScriptInput): Promise<{ id: number }> {
    const category = await this.prisma.sentenceCategory.findUnique({
      where: { id: BigInt(input.categoryId) },
      select: { id: true, status: true },
    });
    if (!category) throw AppException.badRequest(`场景分类不存在：${input.categoryId}`);
    if (category.status !== 1) throw AppException.badRequest('场景分类已停用');
    const name = input.name.trim();
    if (!name) throw AppException.badRequest('剧本名不能为空');
    const duplicate = await this.prisma.stageScript.findFirst({
      where: { categoryId: BigInt(input.categoryId), name },
      select: { id: true },
    });
    if (duplicate) throw AppException.conflict(`该场景下已有同名剧本「${name}」`);
    const last = await this.prisma.stageScript.aggregate({
      where: { categoryId: BigInt(input.categoryId) },
      _max: { sort: true },
    });
    const row = await this.prisma.stageScript.create({
      data: {
        categoryId: BigInt(input.categoryId),
        name,
        blurb: input.blurb?.trim() ?? '',
        sort: input.sort ?? (last._max.sort ?? 0) + 1,
        status: input.status ?? 1,
      },
    });
    this.logger.log(`[Stage] 新增剧本 #${row.id}「${row.name}」（场景 ${input.categoryId}）`);
    return { id: Number(row.id) };
  }

  /** 后台-编辑剧本：改名/简介/排序/启停；换场景会改变归属，允许但需校验。 */
  async updateScript(id: number, input: UpdateStageScriptInput): Promise<void> {
    const row = await this.prisma.stageScript.findUnique({ where: { id: BigInt(id) } });
    if (!row) throw AppException.notFound('剧本不存在');
    if (input.categoryId !== undefined && Number(row.categoryId) !== input.categoryId) {
      const category = await this.prisma.sentenceCategory.findUnique({
        where: { id: BigInt(input.categoryId) },
        select: { id: true, status: true },
      });
      if (!category) throw AppException.badRequest(`场景分类不存在：${input.categoryId}`);
      if (category.status !== 1) throw AppException.badRequest('场景分类已停用');
    }
    const name = input.name?.trim();
    if (name !== undefined && name.length === 0) throw AppException.badRequest('剧本名不能为空');
    const categoryId = input.categoryId !== undefined ? BigInt(input.categoryId) : row.categoryId;
    if (name !== undefined && name !== row.name) {
      const duplicate = await this.prisma.stageScript.findFirst({
        where: { categoryId, name, NOT: { id: row.id } },
        select: { id: true },
      });
      if (duplicate) throw AppException.conflict(`该场景下已有同名剧本「${name}」`);
    }
    await this.prisma.stageScript.update({
      where: { id: row.id },
      data: {
        ...(input.categoryId !== undefined ? { categoryId } : {}),
        ...(name !== undefined ? { name } : {}),
        ...(input.blurb !== undefined ? { blurb: input.blurb.trim() } : {}),
        ...(input.sort !== undefined ? { sort: input.sort } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
      },
    });
    this.logger.log(`[Stage] 编辑剧本 #${row.id}「${row.name}」`);
  }

  /** 后台-启停剧本：停用后客户端整条剧本线不可见，历史进度保留。 */
  async setScriptStatus(id: number, status: 0 | 1): Promise<void> {
    const row = await this.prisma.stageScript.findUnique({ where: { id: BigInt(id) } });
    if (!row) throw AppException.notFound('剧本不存在');
    await this.prisma.stageScript.update({ where: { id: row.id }, data: { status } });
    this.logger.log(`[Stage] 剧本 #${row.id}「${row.name}」${status === 1 ? '启用' : '停用'}`);
  }

  /** 后台-删除剧本：连同其下关卡一起删（进度/会话按 storyId 记，保留不伤历史）。 */
  async deleteScript(id: number): Promise<{ deletedStories: number }> {
    const row = await this.prisma.stageScript.findUnique({ where: { id: BigInt(id) } });
    if (!row) throw AppException.notFound('剧本不存在');
    const deleted = await this.prisma.stageStory.deleteMany({ where: { scriptId: row.id } });
    await this.prisma.stageScript.delete({ where: { id: row.id } });
    this.logger.log(`[Stage] 删除剧本 #${row.id}「${row.name}」及其 ${deleted.count} 个关卡`);
    return { deletedStories: deleted.count };
  }

  /* ------------------------------ 后台：关卡 CRUD ------------------------------ */

  /** 后台-关卡列表（含停用的，附剧本/场景名与统计）。 */
  async adminStories(): Promise<StageStoryAdminItem[]> {
    const [rows, scripts, categories, sessionCounts, participantRaw, clearedCounts] = await Promise.all([
      this.prisma.stageStory.findMany(),
      this.prisma.stageScript.findMany({ select: { id: true, name: true, categoryId: true } }),
      this.prisma.sentenceCategory.findMany({ select: { id: true, name: true } }),
      this.prisma.stageDialogueSession.groupBy({ by: ['storyId'], _count: { _all: true } }),
      this.prisma.stageDialogueSession.groupBy({ by: ['userId', 'storyId'], _count: { _all: true } }),
      this.prisma.studyStageProgress.groupBy({
        by: ['storyId'],
        where: { dialogueClearedAt: { not: null } },
        _count: { _all: true },
      }),
    ]);
    const scriptOf = new Map(scripts.map((row) => [String(row.id), row]));
    const categoryNameOf = new Map(categories.map((row) => [String(row.id), row.name]));
    const sessionOf = new Map(sessionCounts.map((row) => [String(row.storyId), row._count._all]));
    const clearedOf = new Map(clearedCounts.map((row) => [String(row.storyId), row._count._all]));
    const participantOf = new Map<string, number>();
    for (const row of participantRaw) {
      const key = String(row.storyId);
      participantOf.set(key, (participantOf.get(key) ?? 0) + 1);
    }
    const scriptOrder = new Map(scripts.map((row, index) => [String(row.id), index]));
    return rows
      .map((row) => {
        const script = scriptOf.get(String(row.scriptId));
        return {
          id: Number(row.id),
          scriptId: Number(row.scriptId),
          scriptName: script?.name ?? '（剧本已删除）',
          categoryId: script ? Number(script.categoryId) : null,
          categoryName: script ? (categoryNameOf.get(String(script.categoryId)) ?? '（分类已删除）') : '（剧本已删除）',
          title: row.title,
          intro: row.intro,
          outro: row.outro,
          userRole: row.userRole,
          setting: row.setting,
          goal: row.goal,
          minTurns: row.minTurns,
          maxTurns: row.maxTurns,
          target: row.target,
          rewardXp: row.rewardXp,
          roles: Array.isArray(row.roles) ? (row.roles as unknown as StageRole[]) : [],
          opening: Array.isArray(row.opening) ? (row.opening as unknown as StageLine[]) : [],
          starterHints: Array.isArray(row.starterHints)
            ? (row.starterHints as unknown as Array<{ en: string; zh: string }>)
            : [],
          scriptRounds: parseStageRounds(row.scriptRounds),
          roundCount: parseStageRounds(row.scriptRounds).length,
          sort: row.sort,
          status: row.status,
          sessionCount: sessionOf.get(String(row.id)) ?? 0,
          participantCount: participantOf.get(String(row.id)) ?? 0,
          clearedCount: clearedOf.get(String(row.id)) ?? 0,
          createdAt: row.createdAt.toISOString(),
        };
      })
      .sort(
        (a, b) =>
          (scriptOrder.get(String(a.scriptId)) ?? 99) - (scriptOrder.get(String(b.scriptId)) ?? 99) ||
          a.sort - b.sort ||
          a.id - b.id,
      );
  }

  /** 后台-新增关卡：落到该剧本 sort 末尾。 */
  async createStory(input: CreateStageStoryInput): Promise<{ id: number }> {
    const data = await this.validateStoryInput(input);
    const rounds = this.validateSubmittedRounds(input, input.roles, new Set(input.roles.map((role) => role.nameEn)));
    const last = await this.prisma.stageStory.aggregate({
      where: { scriptId: BigInt(input.scriptId) },
      _max: { sort: true },
    });
    const row = await this.prisma.stageStory.create({
      data: {
        ...data,
        ...(rounds ? { scriptRounds: rounds as never } : {}),
        sort: (last._max.sort ?? 0) + 1,
        status: 1,
      } as never,
    });
    this.logger.log(`[Stage] 新增关卡 #${row.id}「${row.title}」（剧本 ${input.scriptId}）`);
    return { id: Number(row.id) };
  }

  /** 校验后台提交的固定剧本（未提供返回 undefined；不合法抛 400）。 */
  private validateSubmittedRounds(
    input: { scriptRounds?: unknown },
    roles: StageRole[],
    roleNames: Set<string>,
  ): StageRound[] | undefined {
    if (input.scriptRounds === undefined) {
      return undefined;
    }
    const checked = validateStageRounds(input.scriptRounds, roleNames);
    if (!checked.ok) {
      throw AppException.badRequest(`固定剧本不合法：${checked.error}`);
    }
    if (roles.length === 0) {
      throw AppException.badRequest('请先配置出场角色');
    }
    return checked.rounds;
  }

  /** 后台-编辑关卡：未提交字段回落到旧值，再整体校验；允许换剧本。 */
  async updateStory(id: number, input: UpdateStageStoryInput): Promise<void> {
    const row = await this.prisma.stageStory.findUnique({ where: { id: BigInt(id) } });
    if (!row) throw AppException.notFound('关卡不存在');
    const merged = {
      scriptId: input.scriptId ?? Number(row.scriptId),
      title: input.title ?? row.title,
      intro: input.intro ?? row.intro,
      outro: input.outro ?? row.outro,
      userRole: input.userRole ?? row.userRole,
      setting: input.setting ?? row.setting,
      goal: input.goal ?? row.goal,
      minTurns: input.minTurns ?? row.minTurns,
      maxTurns: input.maxTurns ?? row.maxTurns,
      target: input.target ?? row.target,
      rewardXp: input.rewardXp ?? row.rewardXp,
      roles: (input.roles ?? (Array.isArray(row.roles) ? row.roles : [])) as StageRole[],
      opening: (input.opening ?? (Array.isArray(row.opening) ? row.opening : [])) as StageLine[],
      starterHints: (input.starterHints ?? (Array.isArray(row.starterHints) ? row.starterHints : [])) as Array<{
        en: string;
        zh: string;
      }>,
    };
    const data = await this.validateStoryInput(merged);
    const rounds =
      input.scriptRounds !== undefined
        ? this.validateSubmittedRounds(input, merged.roles, new Set(merged.roles.map((role) => role.nameEn)))
        : undefined;
    await this.prisma.stageStory.update({
      where: { id: row.id },
      data: { ...data, ...(rounds ? { scriptRounds: rounds as never } : {}) } as never,
    });
    this.logger.log(`[Stage] 编辑关卡 #${row.id}「${row.title}」`);
  }

  /** 后台-启停关卡：停用后客户端地图/详情不可见，历史进度与会话保留。 */
  async setStoryStatus(id: number, status: 0 | 1): Promise<void> {
    const row = await this.prisma.stageStory.findUnique({ where: { id: BigInt(id) } });
    if (!row) throw AppException.notFound('关卡不存在');
    await this.prisma.stageStory.update({ where: { id: row.id }, data: { status } });
    this.logger.log(`[Stage] 关卡 #${row.id}「${row.title}」${status === 1 ? '启用' : '停用'}`);
  }

  /** 后台-删除关卡：物理删除（进度/会话按 storyId 记，保留不伤历史）。 */
  async deleteStory(id: number): Promise<{ sessionCount: number }> {
    const row = await this.prisma.stageStory.findUnique({ where: { id: BigInt(id) } });
    if (!row) throw AppException.notFound('关卡不存在');
    const sessionCount = await this.prisma.stageDialogueSession.count({ where: { storyId: row.id } });
    await this.prisma.stageStory.delete({ where: { id: row.id } });
    this.logger.log(`[Stage] 删除关卡 #${row.id}「${row.title}」（关联会话 ${sessionCount} 条保留）`);
    return { sessionCount };
  }

  /** 后台-剧本内排序：ids 必须全部属于该剧本，按数组顺序重写 sort。 */
  async reorderStories(scriptId: number, ids: number[]): Promise<void> {
    const script = await this.prisma.stageScript.findUnique({ where: { id: BigInt(scriptId) }, select: { id: true } });
    if (!script) throw AppException.badRequest(`剧本不存在：${scriptId}`);
    const rows = await this.prisma.stageStory.findMany({
      where: { id: { in: ids.map((id) => BigInt(id)) } },
      select: { id: true, scriptId: true },
    });
    if (rows.length !== ids.length || rows.some((row) => row.scriptId !== script.id)) {
      throw AppException.badRequest('ids 必须全部属于该剧本');
    }
    await this.prisma.$transaction(
      ids.map((id, index) => this.prisma.stageStory.update({ where: { id: BigInt(id) }, data: { sort: index + 1 } })),
    );
  }

  /**
   * 后台-AI 生成关卡草稿：校验剧本后调文本模型出一整套剧情，**不落库**——
   * 返回草稿由运营在编辑弹窗里审核/微调，确认后再走 createStory 入库。
   */
  async generateStoryDraft(
    scriptId: number,
  ): Promise<StageStoryDraft & { scriptId: number; scriptRounds: StageRound[] }> {
    const script = await this.prisma.stageScript.findUnique({ where: { id: BigInt(scriptId) } });
    if (!script) throw AppException.badRequest(`剧本不存在：${scriptId}`);
    const category = await this.prisma.sentenceCategory.findUnique({
      where: { id: script.categoryId },
      select: { name: true, status: true },
    });
    if (!category) throw AppException.badRequest('剧本所属场景分类不存在');
    if (category.status !== 1) throw AppException.badRequest('剧本所属场景分类已停用');
    const existing = await this.prisma.stageStory.findMany({
      where: { scriptId: script.id },
      select: { title: true },
    });
    const draft = await this.ai.generateStageStory(
      `场景「${category.name}」下的剧本「${script.name}」`,
      category.name,
      existing.map((row) => row.title),
    );
    // 同时生成固定选项剧本（可选）：失败不阻断草稿，运营可在保存后单独补生成
    let scriptRounds: StageRound[] = [];
    try {
      scriptRounds = await this.generateRoundsForStoryInput(draft);
    } catch (error) {
      this.logger.warn(`[Stage] 草稿「${draft.title}」固定剧本生成失败：${String(error)}`);
    }
    this.logger.log(`[Stage] AI 生成关卡草稿「${draft.title}」（剧本 ${scriptId}，${scriptRounds.length} 轮），待审核`);
    return { ...draft, scriptId, scriptRounds };
  }

  /** 按剧情大纲调模型生成固定选项剧本（6~12 轮，5 选 1）。 */
  private async generateRoundsForStoryInput(input: {
    title: string;
    setting: string;
    userRole: string;
    goal: string;
    roles: Array<{ nameEn: string; name: string; persona: string }>;
    minTurns: number;
    maxTurns: number;
  }): Promise<StageRound[]> {
    const minRounds = Math.max(STAGE_MIN_ROUNDS, Math.min(input.minTurns || STAGE_MIN_ROUNDS, STAGE_MAX_ROUNDS));
    const maxRounds = Math.max(minRounds, Math.min(input.maxTurns || STAGE_MAX_ROUNDS, STAGE_MAX_ROUNDS));
    return this.ai.generateStageRounds({
      title: input.title,
      setting: input.setting,
      userRole: input.userRole,
      goal: input.goal,
      roles: input.roles.map((role) => ({ nameEn: role.nameEn, name: role.name, persona: role.persona })),
      minRounds,
      maxRounds,
    });
  }

  /** 后台-为某个已有关卡生成（或重新生成）固定选项剧本并入库。 */
  async generateStoryRounds(storyId: number): Promise<{ storyId: number; roundCount: number }> {
    const row = await this.prisma.stageStory.findUnique({ where: { id: BigInt(storyId) } });
    if (!row) throw AppException.notFound('关卡不存在');
    const roles = Array.isArray(row.roles) ? (row.roles as unknown as StageRole[]) : [];
    if (roles.length === 0) throw AppException.badRequest('关卡没有配置出场角色');
    const rounds = await this.generateRoundsForStoryInput({
      title: row.title,
      setting: row.setting,
      userRole: row.userRole,
      goal: row.goal,
      roles,
      minTurns: row.minTurns,
      maxTurns: row.maxTurns,
    });
    await this.prisma.stageStory.update({
      where: { id: row.id },
      data: { scriptRounds: rounds as never },
    });
    this.logger.log(`[Stage] 关卡 #${row.id}「${row.title}」固定剧本已生成（${rounds.length} 轮）`);
    return { storyId, roundCount: rounds.length };
  }

  /**
   * 后台-批量补齐缺失的固定剧本（force=false 只补未生成的）。
   * 逐关串行调用 AI（内部有模型并发闸门），返回成功与失败清单。
   */
  async generateMissingStoryRounds(
    force = false,
  ): Promise<{ generated: number[]; skipped: number[]; failed: Array<{ storyId: number; error: string }> }> {
    const rows = await this.prisma.stageStory.findMany({ orderBy: [{ id: 'asc' }] });
    const generated: number[] = [];
    const skipped: number[] = [];
    const failed: Array<{ storyId: number; error: string }> = [];
    for (const row of rows) {
      const roles = Array.isArray(row.roles) ? (row.roles as unknown as StageRole[]) : [];
      const existing = validateStageRounds(row.scriptRounds, new Set(roles.map((role) => role.nameEn)));
      if (!force && existing.ok) {
        skipped.push(Number(row.id));
        continue;
      }
      try {
        const result = await this.generateStoryRounds(Number(row.id));
        generated.push(result.storyId);
      } catch (error) {
        failed.push({ storyId: Number(row.id), error: error instanceof Error ? error.message : String(error) });
      }
    }
    this.logger.log(
      `[Stage] 批量生成固定剧本：成功 ${generated.length}，跳过 ${skipped.length}，失败 ${failed.length}`,
    );
    return { generated, skipped, failed };
  }

  /* ------------------------------ 场景长对话 ------------------------------ */

  /**
   * 进入关卡：有进行中的会话就续聊，否则新建并把开场白写进消息表。
   * @param storyId 关卡 id（stage_story.id）
   * @param restart 为 true 时把旧会话标记 abandoned 后重新开一局
   */
  async startDialogue(userId: number, storyId: number, restart = false): Promise<StageDialogueView> {
    const found = await this.storyOfId(storyId);
    if (!found) throw AppException.notFound('关卡不存在');
    const { story, script } = found;
    await this.assertUnlocked(userId, storyId);
    const rounds = story.rounds ?? [];
    if (rounds.length === 0) {
      throw AppException.badRequest('本关剧本尚未生成，暂时无法闯关');
    }

    const uid = BigInt(userId);
    const sid = BigInt(storyId);
    const active = await this.prisma.stageDialogueSession.findFirst({
      where: { userId: uid, storyId: sid, status: 'active' },
      orderBy: { id: 'desc' },
    });
    // 旧自由对话会话的 lastHints 是 starterHints JSON（新会话恒为 null）：
    // 遇到旧会话不续聊，直接废弃并从第一轮重新开始，避免轮次与固定剧本错位。
    const legacyActive = Boolean(active && active.lastHints != null);

    if (active && !restart && !legacyActive) {
      return this.dialogueView(active, story);
    }
    if (active && (restart || legacyActive)) {
      await this.prisma.stageDialogueSession.update({
        where: { id: active.id },
        data: { status: 'abandoned', endedAt: new Date() },
      });
    }

    const session = await this.prisma.$transaction(async (tx) => {
      const created = await tx.stageDialogueSession.create({
        data: {
          userId: uid,
          storyId: sid,
          // categoryId 仅作统计维度（按场景汇总会话数），玩法进度按 storyId 记
          categoryId: script.categoryId,
          // 默认开启翻译；translationUsed 在用户实际「开着翻译作答」时才置位，
          // 这样「进局就关掉翻译」仍可拿到无翻译加成，而「全程开着、最后才关」会被粘住。
          showTranslation: true,
          translationUsed: false,
          lastHints: null,
        },
        select: { id: true },
      });
      // 固定剧本第一轮的 NPC 台词就是开场白
      await tx.stageDialogueMessage.createMany({
        data: rounds[0]!.npc.map((line) => ({
          sessionId: created.id,
          role: 'npc',
          speaker: line.speaker,
          contentEn: line.contentEn,
          contentZh: line.contentZh,
        })),
      });
      return created;
    });
    this.logger.log(`情景对话开始 user=${userId} story=${storyId} session=${session.id}`);
    return this.dialogueView(session, story);
  }

  /** 只读取进行中的会话（没有返回 null，用于刷新页面时判断）。 */
  async getDialogue(userId: number, storyId: number): Promise<StageDialogueView | null> {
    const found = await this.storyOfId(storyId);
    if (!found) throw AppException.notFound('关卡不存在');
    const active = await this.prisma.stageDialogueSession.findFirst({
      where: { userId: BigInt(userId), storyId: BigInt(storyId), status: 'active' },
      orderBy: { id: 'desc' },
    });
    return active ? this.dialogueView(active, found.story) : null;
  }

  /**
   * 选择一次回答（服务端权威判题，不调用 AI）。
   *
   * - 选对：记录玩家的回答，把下一轮的 NPC 台词写进消息流；最后一轮选对即通关；
   * - 选错：原地重选并累计错误次数，第 `STAGE_MAX_WRONG` 次答错判闯关失败（status=failed），
   *   必须重新开始（restart=true 开新会话从第一轮重来）。
   */
  async answer(userId: number, storyId: number, optionId: number): Promise<StageAnswerResult> {
    const found = await this.storyOfId(storyId);
    if (!found) throw AppException.notFound('关卡不存在');
    const story = found.story;
    const rounds = story.rounds ?? [];
    if (rounds.length === 0) throw AppException.badRequest('本关剧本尚未生成，暂时无法闯关');

    const session = await this.prisma.stageDialogueSession.findFirst({
      where: { userId: BigInt(userId), storyId: BigInt(storyId), status: 'active' },
      orderBy: { id: 'desc' },
    });
    if (!session) throw AppException.badRequest('本局已结束，请重新进入关卡');
    const roundIndex = session.turnCount;
    const round = rounds[roundIndex];
    if (!round) throw AppException.badRequest('本关已经完成了');

    const option = round.options[optionId];
    if (!Number.isInteger(optionId) || !option) {
      throw AppException.badRequest('选项不合法');
    }
    // 用过翻译的粘性记录：只要作答时开着翻译就算用过
    const translationUsed = session.translationUsed || session.showTranslation;

    if (optionId !== round.answer) {
      const wrongCount = (session.wrongCount ?? 0) + 1;
      const failed = wrongCount >= STAGE_MAX_WRONG;
      const feedback = failed ? this.buildFeedback(story, false, wrongCount) : null;
      await this.prisma.stageDialogueSession.update({
        where: { id: session.id },
        data: {
          wrongCount,
          translationUsed,
          ...(failed
            ? {
                status: 'failed',
                endedAt: new Date(),
                summary: feedback!.summary,
                feedback: JSON.stringify(feedback),
              }
            : {}),
        },
      });
      return { correct: false, failed, view: await this.dialogueView({ id: session.id }, story) };
    }

    // 选对：写玩家回答 + 下一轮 NPC 台词（若还有下一轮）
    const next = roundIndex + 1;
    const completed = next >= rounds.length;
    const newMessages: Array<{
      sessionId: bigint;
      role: string;
      speaker: string | null;
      contentEn: string;
      contentZh: string | null;
    }> = [
      {
        sessionId: session.id,
        role: 'user',
        speaker: null,
        contentEn: option.en,
        contentZh: option.zh,
      },
    ];
    if (!completed) {
      for (const line of rounds[next]!.npc) {
        newMessages.push({
          sessionId: session.id,
          role: 'npc',
          speaker: line.speaker,
          contentEn: line.contentEn,
          contentZh: line.contentZh,
        });
      }
    }
    const feedback = completed ? this.buildFeedback(story, true, session.wrongCount ?? 0) : null;
    await this.prisma.$transaction(async (tx) => {
      await tx.stageDialogueMessage.createMany({ data: newMessages });
      await tx.stageDialogueSession.update({
        where: { id: session.id },
        data: {
          turnCount: next,
          translationUsed,
          goalReached: completed || session.goalReached,
          cleared: completed,
          ...(completed
            ? {
                status: 'completed',
                endedAt: new Date(),
                summary: feedback!.summary,
                feedback: JSON.stringify(feedback),
              }
            : {}),
        },
      });
    });
    if (completed) {
      await this.prisma.studyStageProgress.upsert({
        where: { userId_storyId: { userId: BigInt(userId), storyId: BigInt(storyId) } },
        create: {
          userId: BigInt(userId),
          storyId: BigInt(storyId),
          categoryId: found.script.categoryId,
          dialogueClearedAt: new Date(),
          dialogueTurns: next,
        },
        update: { dialogueClearedAt: new Date(), dialogueTurns: next },
      });
    }
    return { correct: true, failed: false, view: await this.dialogueView({ id: session.id }, story) };
  }

  /**
   * @deprecated 旧的自由输入对话已停用（改为固定 5 选 1 作答）。
   * 保留方法签名仅为兼容旧客户端的调用：直接返回 400，引导升级后改用 `/dialogue/answer`。
   */
  async sendMessage(
    _userId: number,
    _storyId: number,
    _raw: string,
    _showTranslation = true,
  ): Promise<StageTurnResult> {
    throw AppException.badRequest('本关已改为选择回答的玩法，请选择正确的回答');
  }

  /** 主动放弃本关（未通关结束；失败/通关由 answer 决定）。 */
  async endDialogue(userId: number, storyId: number): Promise<StageDialogueView> {
    const found = await this.storyOfId(storyId);
    if (!found) throw AppException.notFound('关卡不存在');
    const story = found.story;
    const session = await this.prisma.stageDialogueSession.findFirst({
      where: { userId: BigInt(userId), storyId: BigInt(storyId), status: 'active' },
      orderBy: { id: 'desc' },
    });
    if (!session) throw AppException.badRequest('对话已经结束了');
    const feedback = this.buildFeedback(story, false, session.wrongCount ?? 0);
    await this.prisma.stageDialogueSession.update({
      where: { id: session.id },
      data: {
        status: 'ended',
        cleared: false,
        endedAt: new Date(),
        summary: feedback.summary,
        feedback: JSON.stringify(feedback),
      },
    });
    return this.dialogueView({ id: session.id }, story);
  }

  /** 规则化复盘文案（不调用 AI；按是否通关、答错次数生成固定反馈）。 */
  private buildFeedback(story: StageStory, cleared: boolean, wrongCount: number): StageDialogueSummary {
    if (cleared) {
      return {
        summary:
          wrongCount === 0
            ? `一次就选对了全部回答，你把「${story.goal}」这件事顺利办成了。`
            : `完成了「${story.goal}」，全程答错 ${wrongCount} 次后都改对了。`,
        highlights:
          wrongCount === 0
            ? ['全部回答一次选对', '表达贴合场景']
            : ['坚持到最后完成了目标', `答错 ${wrongCount} 次后都改对了`],
        improvements: wrongCount === 0 ? ['可以试着关掉翻译再挑战一次'] : ['留意答错那几轮的场景语气和关键信息'],
      };
    }
    if (wrongCount >= STAGE_MAX_WRONG) {
      return {
        summary: `累计答错 ${STAGE_MAX_WRONG} 次，本关闯关失败。重新开始再来一次吧。`,
        highlights: ['已经在尝试用英语回应了'],
        improvements: ['先看清 NPC 刚说了什么，再挑最贴合的回答'],
      };
    }
    return {
      summary: '这一段先到这里，下次再来挑战吧。',
      highlights: ['愿意开口就是进步'],
      improvements: ['试着走到最后，把目标完成'],
    };
  }

  /** 组装一轮的展示视图（选项按会话 id + 轮次确定性打乱，刷新不乱跳）。 */
  private roundView(rounds: StageRound[], sessionId: bigint, index: number): StageRoundView | null {
    const round = rounds[index];
    if (!round) return null;
    const order = shuffledOptionOrder(Number(sessionId), index, round.options.length);
    return {
      index,
      total: rounds.length,
      npc: round.npc.map((line) => ({
        speaker: line.speaker,
        contentEn: line.contentEn,
        contentZh: line.contentZh,
      })),
      options: order
        .map((id) => round.options[id] && { id, en: round.options[id]!.en, zh: round.options[id]!.zh })
        .filter((item): item is StageRoundOptionView => Boolean(item)),
    };
  }

  /** 装配会话视图（开场白/历史/当前轮/复盘一次性给前端）。 */
  private async dialogueView(session: { id: bigint }, story: StageStory): Promise<StageDialogueView> {
    const row = await this.prisma.stageDialogueSession.findUnique({
      where: { id: session.id },
      select: {
        id: true,
        status: true,
        turnCount: true,
        wrongCount: true,
        goalReached: true,
        cleared: true,
        showTranslation: true,
        lastHints: true,
        summary: true,
        feedback: true,
      },
    });
    if (!row) throw AppException.notFound('对话不存在');
    const messages = await this.prisma.stageDialogueMessage.findMany({
      where: { sessionId: session.id },
      orderBy: { id: 'asc' },
      select: { id: true, role: true, speaker: true, contentEn: true, contentZh: true, createdAt: true },
    });
    const rounds = story.rounds ?? [];
    const currentRound =
      row.status === 'active' && row.turnCount < rounds.length ? this.roundView(rounds, row.id, row.turnCount) : null;
    return {
      sessionId: Number(row.id),
      status: row.status,
      mode: 'choice',
      turnCount: row.turnCount,
      goalReached: row.goalReached,
      cleared: row.cleared,
      totalRounds: rounds.length,
      wrongCount: row.wrongCount ?? 0,
      maxWrong: STAGE_MAX_WRONG,
      currentRound,
      showTranslation: row.showTranslation,
      hints: [],
      title: story.title,
      intro: story.intro,
      goal: story.goal,
      minTurns: story.minTurns,
      maxTurns: story.maxTurns,
      roles: story.roles.map((role) => ({ nameEn: role.nameEn, name: role.name, emoji: role.emoji })),
      messages: messages.map((item) => ({
        id: Number(item.id),
        role: item.role === 'user' ? 'user' : 'npc',
        speaker: item.speaker,
        contentEn: item.contentEn,
        contentZh: item.contentZh,
        createdAt: item.createdAt.toISOString(),
      })),
      summary: row.summary,
      feedback: parseFeedback(row.feedback),
    };
  }

  /** 校验关卡是否已解锁（剧本内顺序解锁）。 */
  private async assertUnlocked(userId: number, storyId: number): Promise<void> {
    const overview = await this.getStages(userId);
    const stage = overview.chapters.flatMap((item) => item.stages).find((item) => item.id === storyId);
    if (!stage) throw AppException.notFound('关卡不存在');
    if (!stage.unlocked) throw AppException.badRequest('先完成上一关的场景对话吧');
  }

  /* ------------------------------ 旧版答题统计 ------------------------------ */

  /**
   * 记录一次作答（旧版口径，仅保留历史统计）。
   * 不再写 dialogueClearedAt，不影响解锁与通关；任何异常都不应影响答题结果。
   */
  async recordAnswer(userId: number, categoryId: number, categoryName: string, isCorrect: boolean): Promise<void> {
    // 只记录「有剧本归属」的场景（答题链路对每题都会调过来，未归属直接跳过）
    const script = await this.prisma.stageScript.findFirst({
      where: { categoryId: BigInt(categoryId), status: 1 },
      select: { id: true },
    });
    if (!script) return;
    const uid = BigInt(userId);
    const cid = BigInt(categoryId);
    // 旧版答题统计按分类记一行（storyId 为空），与关卡对话进度分开
    const existing = await this.prisma.studyStageProgress.findFirst({
      where: { userId: uid, categoryId: cid, storyId: null },
      select: { id: true },
    });
    if (existing) {
      await this.prisma.studyStageProgress.update({
        where: { id: existing.id },
        data: {
          answerCount: { increment: 1 },
          ...(isCorrect ? { correctCount: { increment: 1 } } : {}),
        },
      });
      return;
    }
    await this.prisma.studyStageProgress.create({
      data: { userId: uid, categoryId: cid, correctCount: isCorrect ? 1 : 0, answerCount: 1 },
    });
  }

  /** 领取通关奖励（幂等；只认对话通关）。无翻译通关额外加成。 */
  async claim(userId: number, storyId: number): Promise<ClaimResult> {
    const found = await this.storyOfId(storyId);
    if (!found) throw AppException.notFound('关卡不存在');
    const story = found.story;

    const uid = BigInt(userId);
    const sid = BigInt(storyId);
    const [progress, user, existing, clearing] = await Promise.all([
      this.prisma.studyStageProgress.findUnique({
        where: { userId_storyId: { userId: uid, storyId: sid } },
        select: { dialogueClearedAt: true },
      }),
      this.prisma.clientUser.findUnique({ where: { id: uid }, select: { xp: true } }),
      this.prisma.clientXpLog.findUnique({ where: { eventKey: claimKey(userId, storyId) }, select: { id: true } }),
      // 找出通关的那一局（最近一次 cleared 的会话），用它的 translationUsed 判定是否无翻译通关
      this.prisma.stageDialogueSession.findFirst({
        where: { userId: uid, storyId: sid, cleared: true },
        orderBy: { endedAt: 'desc' },
        select: { translationUsed: true },
      }),
    ]);

    if (!progress?.dialogueClearedAt) {
      throw AppException.badRequest('完成场景对话并达成目标后才能领取');
    }
    if (existing) {
      return { awarded: false, alreadyClaimed: true, rewardXp: 0, bonusXp: 0, xp: user?.xp ?? 0 };
    }

    // 本局全程关闭翻译 → 额外加成（基础奖励的 50%）；用过翻译则不加。
    const noTranslation = !clearing?.translationUsed;
    const bonus = noTranslation ? Math.round(story.rewardXp * NO_TRANSLATION_BONUS_RATIO) : 0;

    const baseAwarded = await this.gamify.awardXp(
      userId,
      'stage_clear',
      claimKey(userId, storyId),
      story.rewardXp,
      `情景闯关通关：${story.title}`,
    );
    const bonusAwarded =
      bonus > 0
        ? await this.gamify.awardXp(
            userId,
            'stage_no_translation',
            bonusKey(userId, storyId),
            bonus,
            `无翻译通关加成：${story.title}`,
          )
        : false;
    const latest =
      baseAwarded || bonusAwarded
        ? await this.prisma.clientUser.findUnique({ where: { id: uid }, select: { xp: true } })
        : user;
    return {
      awarded: baseAwarded || bonusAwarded,
      alreadyClaimed: false,
      rewardXp: baseAwarded ? story.rewardXp : 0,
      bonusXp: bonusAwarded ? bonus : 0,
      xp: latest?.xp ?? 0,
    };
  }

  /**
   * 切换翻译显示开关（持久化到会话）。
   * 开启翻译即把 translationUsed 置位（粘性，不可撤销）——防止「全程开着、最后一句才关」骗加成。
   * 关闭翻译不清空 translationUsed，已用过就仍是用过。
   */
  async setTranslation(userId: number, storyId: number, show: boolean): Promise<{ showTranslation: boolean }> {
    const session = await this.prisma.stageDialogueSession.findFirst({
      where: { userId: BigInt(userId), storyId: BigInt(storyId), status: 'active' },
      orderBy: { id: 'desc' },
    });
    if (!session) throw AppException.badRequest('没有进行中的对话');
    await this.prisma.stageDialogueSession.update({
      where: { id: session.id },
      data: {
        showTranslation: show,
        translationUsed: session.translationUsed || show,
      },
    });
    return { showTranslation: show };
  }

  /** 已通关关卡数（成就判定用；只数对话通关）。 */
  async clearedCount(userId: number): Promise<number> {
    return this.prisma.studyStageProgress.count({
      where: { userId: BigInt(userId), dialogueClearedAt: { not: null } },
    });
  }

  /* ------------------------------ 后台管理（运营） ------------------------------ */

  /** 后台-关卡总览条目：剧情 + 每关的参与/通关/领奖统计。 */
  async adminOverview(): Promise<StageAdminChapter[]> {
    const categories = await this.prisma.sentenceCategory.findMany({
      where: { status: 1 },
      orderBy: [{ sort: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true },
    });
    const categoryById = new Map(categories.map((row) => [String(row.id), row]));

    // 一次性聚合各关卡的会话/进度统计，避免每关一条查询
    const [sessionAll, sessionActive, sessionCleared, sessionNoTrans, clearedProgress, participantRaw, claimKeys] =
      await Promise.all([
        this.prisma.stageDialogueSession.groupBy({ by: ['storyId'], _count: { _all: true } }),
        this.prisma.stageDialogueSession.groupBy({
          by: ['storyId'],
          where: { status: 'active' },
          _count: { _all: true },
        }),
        this.prisma.stageDialogueSession.groupBy({
          by: ['storyId'],
          where: { cleared: true },
          _count: { _all: true },
          _avg: { turnCount: true },
        }),
        this.prisma.stageDialogueSession.groupBy({
          by: ['storyId'],
          where: { cleared: true, translationUsed: false },
          _count: { _all: true },
        }),
        this.prisma.studyStageProgress.groupBy({
          by: ['storyId'],
          where: { dialogueClearedAt: { not: null } },
          _count: { _all: true },
        }),
        // 参与人数 = 去重用户数，Prisma 的 count(distinct) 按关卡逐条太碎，用一条原生聚合
        this.prisma.$queryRaw<Array<{ sid: bigint; cnt: bigint | number }>>`
          SELECT story_id AS sid, COUNT(DISTINCT user_id) AS cnt
          FROM stage_dialogue_session
          GROUP BY story_id`,
        // 领奖数：eventKey = `stage:{userId}:{storyId}`；startsWith 'stage:' 天然排除 stage-bonus:
        this.prisma.clientXpLog.findMany({ where: { eventKey: { startsWith: 'stage:' } }, select: { eventKey: true } }),
      ]);

    const countOf = (rows: Array<{ storyId: bigint | null; _count: { _all: number } }>, sid: bigint): number =>
      rows.find((row) => row.storyId === sid)?._count._all ?? 0;
    const avgOf = (
      rows: Array<{ storyId: bigint | null; _avg: { turnCount: number | null } }>,
      sid: bigint,
    ): number | null => {
      const hit = rows.find((row) => row.storyId === sid);
      return hit?._avg.turnCount ?? null;
    };
    const participantOf = new Map<string, number>(participantRaw.map((row) => [String(row.sid), Number(row.cnt)]));
    const claimedOf = new Map<string, number>();
    for (const row of claimKeys) {
      // 解析 `stage:{userId}:{storyId}` 的末段 storyId
      const parts = row.eventKey.split(':');
      const sid = parts[2];
      if (sid) claimedOf.set(sid, (claimedOf.get(sid) ?? 0) + 1);
    }

    const [scripts, stories] = await Promise.all([this.listScripts(1), this.listStories(undefined, 1)]);
    const chapters: StageAdminChapter[] = [];
    for (const script of scripts) {
      const category = categoryById.get(String(script.categoryId));
      if (!category) continue;
      const stages: StageAdminOverviewItem[] = [];
      for (const story of stories.filter((item) => item.scriptId === script.id)) {
        const sid = story.id;
        const cleared = countOf(clearedProgress as never, sid);
        const claimed = claimedOf.get(String(sid)) ?? 0;
        stages.push({
          id: Number(sid),
          scriptId: Number(script.id),
          scriptName: script.name,
          categoryName: category.name,
          title: story.title,
          goal: story.goal,
          minTurns: story.minTurns,
          maxTurns: story.maxTurns,
          rewardXp: story.rewardXp,
          sessionCount: countOf(sessionAll as never, sid),
          activeSessionCount: countOf(sessionActive as never, sid),
          participantCount: participantOf.get(String(sid)) ?? 0,
          clearedCount: cleared,
          clearedSessionCount: countOf(sessionCleared as never, sid),
          avgClearedTurns: avgOf(sessionCleared as never, sid),
          noTranslationClearedCount: countOf(sessionNoTrans as never, sid),
          claimableCount: Math.max(0, cleared - claimed),
        });
      }
      if (stages.length > 0) {
        chapters.push({
          key: `script-${script.id}`,
          name: script.name,
          subtitle: script.blurb,
          coverUrl: await this.coverUrlOf(script.coverFileId),
          stages,
        });
      }
    }
    return chapters;
  }

  /** 后台-对话会话分页列表（可按关卡/状态/用户/无翻译筛选）。 */
  async adminSessionList(query: Record<string, unknown>): Promise<{ list: StageSessionAdminItem[]; total: number }> {
    const page = Math.max(1, Number(query.page ?? 1) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize ?? 20) || 20));
    const categoryId = Number(query.categoryId ?? 0) || 0;
    const status = typeof query.status === 'string' && query.status ? query.status : undefined;
    const userId = Number(query.userId ?? 0) || 0;
    const noTranslation = query.noTranslation === '1' || query.noTranslation === true;
    const keyword = typeof query.keyword === 'string' ? query.keyword.trim() : '';

    // 用户昵称关键词需要先落到 userId 集合
    let keywordUserIds: bigint[] | undefined;
    if (keyword) {
      const users = await this.prisma.clientUser.findMany({
        where: { nickname: { contains: keyword } },
        select: { id: true },
      });
      keywordUserIds = users.map((row) => row.id);
      if (keywordUserIds.length === 0) {
        return { list: [], total: 0 };
      }
    }

    const where = {
      ...(categoryId > 0 ? { categoryId: BigInt(categoryId) } : {}),
      ...(status ? { status } : {}),
      ...(userId > 0 ? { userId: BigInt(userId) } : {}),
      ...(noTranslation ? { translationUsed: false, cleared: true } : {}),
      ...(keywordUserIds ? { userId: { in: keywordUserIds } } : {}),
    };

    const [rows, total] = await Promise.all([
      this.prisma.stageDialogueSession.findMany({
        where,
        orderBy: { startedAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          userId: true,
          storyId: true,
          categoryId: true,
          status: true,
          turnCount: true,
          goalReached: true,
          cleared: true,
          showTranslation: true,
          translationUsed: true,
          startedAt: true,
          endedAt: true,
          _count: { select: { messages: true } },
        },
      }),
      this.prisma.stageDialogueSession.count({ where }),
    ]);

    const userIds = [...new Set(rows.map((row) => row.userId))];
    const users = await this.prisma.clientUser.findMany({
      where: { id: { in: userIds } },
      select: { id: true, nickname: true },
    });
    const nicknameOf = new Map(users.map((row) => [String(row.id), row.nickname]));
    const categoryNames = new Map(
      (await this.prisma.sentenceCategory.findMany({ select: { id: true, name: true } })).map((row) => [
        String(row.id),
        row.name,
      ]),
    );
    // 关卡标题从 stage_story 表取（关卡被删时回落分类名）
    const storyRows = await this.prisma.stageStory.findMany({
      where: { id: { in: rows.map((row) => row.storyId) } },
      select: { id: true, title: true },
    });
    const storyTitleOf = new Map(storyRows.map((row) => [String(row.id), row.title]));

    const list: StageSessionAdminItem[] = rows.map((row) => {
      const categoryName = categoryNames.get(String(row.categoryId)) ?? '';
      return {
        id: Number(row.id),
        userId: Number(row.userId),
        nickname: nicknameOf.get(String(row.userId)) ?? `用户${Number(row.userId)}`,
        categoryId: Number(row.categoryId),
        storyId: Number(row.storyId),
        stageTitle: storyTitleOf.get(String(row.storyId)) ?? categoryName,
        status: row.status,
        turnCount: row.turnCount,
        goalReached: row.goalReached,
        cleared: row.cleared,
        showTranslation: row.showTranslation,
        translationUsed: row.translationUsed,
        messageCount: row._count.messages,
        startedAt: row.startedAt.toISOString(),
        endedAt: row.endedAt?.toISOString() ?? null,
      };
    });
    return { list, total };
  }

  /** 后台-会话详情：完整消息流（运营抽查 AI 回复质量 / 处理客诉）。 */
  async adminSessionDetail(sessionId: number): Promise<StageSessionAdminDetail> {
    const session = await this.prisma.stageDialogueSession.findUnique({
      where: { id: BigInt(sessionId) },
      select: {
        id: true,
        userId: true,
        storyId: true,
        categoryId: true,
        status: true,
        turnCount: true,
        goalReached: true,
        cleared: true,
        showTranslation: true,
        translationUsed: true,
        summary: true,
        startedAt: true,
        endedAt: true,
      },
    });
    if (!session) throw AppException.notFound('会话不存在');
    const [messages, user, category, story] = await Promise.all([
      this.prisma.stageDialogueMessage.findMany({
        where: { sessionId: session.id },
        orderBy: { id: 'asc' },
        select: { id: true, role: true, speaker: true, contentEn: true, contentZh: true, createdAt: true },
      }),
      this.prisma.clientUser.findUnique({ where: { id: session.userId }, select: { nickname: true } }),
      this.prisma.sentenceCategory.findUnique({ where: { id: session.categoryId }, select: { name: true } }),
      this.prisma.stageStory.findUnique({
        where: { id: session.storyId },
        select: { title: true, goal: true },
      }),
    ]);
    return {
      id: Number(session.id),
      userId: Number(session.userId),
      nickname: user?.nickname ?? `用户${Number(session.userId)}`,
      categoryId: Number(session.categoryId),
      storyId: Number(session.storyId),
      stageTitle: story?.title ?? category?.name ?? '',
      goal: story?.goal ?? '',
      status: session.status,
      turnCount: session.turnCount,
      goalReached: session.goalReached,
      cleared: session.cleared,
      showTranslation: session.showTranslation,
      translationUsed: session.translationUsed,
      summary: session.summary,
      startedAt: session.startedAt.toISOString(),
      endedAt: session.endedAt?.toISOString() ?? null,
      messages: messages.map((row) => ({
        id: Number(row.id),
        role: row.role,
        speaker: row.speaker,
        contentEn: row.contentEn,
        contentZh: row.contentZh,
        createdAt: row.createdAt.toISOString(),
      })),
    };
  }

  /** 后台-强制结束进行中的会话（处理模型卡死/客诉等异常；不改通关与进度）。 */
  async adminCloseSession(sessionId: number): Promise<void> {
    const session = await this.prisma.stageDialogueSession.findUnique({
      where: { id: BigInt(sessionId) },
      select: { id: true, status: true },
    });
    if (!session) throw AppException.notFound('会话不存在');
    if (session.status !== 'active') throw AppException.badRequest('会话已结束，无需处理');
    await this.prisma.stageDialogueSession.update({
      where: { id: session.id },
      data: { status: 'ended', endedAt: new Date() },
    });
  }
}

/** 领取结果。 */
export interface ClaimResult {
  /** 本次是否真的发放了经验（false = 已领过 / 撞每日上限） */
  awarded: boolean;
  /** 是否此前已领取 */
  alreadyClaimed: boolean;
  /** 本次实发基础经验（已领过或撞上限为 0） */
  rewardXp: number;
  /** 无翻译通关的额外加成经验（本局全程关闭翻译才计；已领过或撞上限为 0） */
  bonusXp: number;
  /** 领取后的总经验 */
  xp: number;
}

/* ------------------------------ 后台管理视图类型 ------------------------------ */

/** 后台-关卡总览条目。 */
export interface StageAdminOverviewItem {
  id: number;
  scriptId: number;
  scriptName: string;
  categoryName: string;
  title: string;
  goal: string;
  minTurns: number;
  maxTurns: number;
  rewardXp: number;
  /** 产生过会话的总次数 */
  sessionCount: number;
  /** 进行中的会话数 */
  activeSessionCount: number;
  /** 去重参与用户数 */
  participantCount: number;
  /** 对话通关人数（study_stage_progress.dialogueClearedAt 非空） */
  clearedCount: number;
  /** 通关的会话数 */
  clearedSessionCount: number;
  /** 通关会话平均轮数 */
  avgClearedTurns: number | null;
  /** 无翻译通关的会话数 */
  noTranslationClearedCount: number;
  /** 已通关但未领奖人数 */
  claimableCount: number;
}

/** 后台-关卡总览分组（一个剧本一组，兼容旧字段名 chapter）。 */
export interface StageAdminChapter {
  key: string;
  name: string;
  subtitle: string;
  /** AI 封面图 URL；未生成时为 null（后台可据此显示「待生成」） */
  coverUrl: string | null;
  stages: StageAdminOverviewItem[];
}

/** 后台-剧本管理条目。 */
export interface StageScriptAdminItem {
  id: number;
  categoryId: number;
  categoryName: string;
  name: string;
  blurb: string;
  coverUrl: string | null;
  sort: number;
  /** 1 启用 / 0 停用 */
  status: number;
  /** 剧本下关卡总数（含停用） */
  stageCount: number;
  enabledStageCount: number;
  sessionCount: number;
  createdAt: string;
}

/** 新增/编辑剧本的提交数据。 */
export interface CreateStageScriptInput {
  categoryId: number;
  name: string;
  blurb?: string;
  sort?: number;
  status?: 0 | 1;
}

/** 编辑剧本：全字段可选。 */
export type UpdateStageScriptInput = Partial<CreateStageScriptInput>;

/** 新增/编辑关卡的提交数据（DTO 与 service 共用的形状）。 */
export interface CreateStageStoryInput {
  /** 所属剧本 id（stage_script.id） */
  scriptId: number;
  title: string;
  intro: string;
  outro: string;
  userRole: string;
  setting: string;
  goal: string;
  minTurns: number;
  maxTurns: number;
  target?: number;
  rewardXp: number;
  roles: StageRole[];
  opening: StageLine[];
  starterHints: Array<{ en: string; zh: string }>;
  /** 固定选项剧本（AI 预生成；编辑时传新值即整体覆盖，不传保持不变） */
  scriptRounds?: unknown;
}

/** 编辑关卡：全字段可选（允许换剧本）。 */
export type UpdateStageStoryInput = Partial<CreateStageStoryInput>;

/** 后台-关卡管理条目。 */
export interface StageStoryAdminItem {
  id: number;
  scriptId: number;
  scriptName: string;
  /** 剧本所属分类 id（剧本被删时为 null） */
  categoryId: number | null;
  categoryName: string;
  title: string;
  intro: string;
  outro: string;
  userRole: string;
  setting: string;
  goal: string;
  minTurns: number;
  maxTurns: number;
  target: number;
  rewardXp: number;
  roles: StageRole[];
  opening: StageLine[];
  starterHints: Array<{ en: string; zh: string }>;
  /** 固定选项剧本（后台审核用；含正确答案） */
  scriptRounds: StageRound[];
  /** 固定剧本轮数（0 = 未生成，客户端不可闯关） */
  roundCount: number;
  sort: number;
  /** 1 启用 / 0 停用 */
  status: number;
  sessionCount: number;
  participantCount: number;
  clearedCount: number;
  createdAt: string;
}

/** stage_script 行（内部组装用）。 */
interface StageScriptRow {
  id: bigint;
  categoryId: bigint;
  name: string;
  blurb: string;
  coverFileId: bigint;
  sort: number;
  status: number;
  createdAt: Date;
  updatedAt: Date;
}

/** stage_story 行（内部组装用）。 */
interface StageStoryRow {
  id: bigint;
  scriptId: bigint;
  title: string;
  intro: string;
  outro: string;
  userRole: string;
  setting: string;
  goal: string;
  minTurns: number;
  maxTurns: number;
  target: number;
  rewardXp: number;
  roles: unknown;
  opening: unknown;
  starterHints: unknown;
  /** 固定选项剧本 JSON（null = 未生成） */
  scriptRounds: unknown;
  sort: number;
  status: number;
  createdAt: Date;
  updatedAt: Date;
}

/** 后台-会话列表条目。 */
export interface StageSessionAdminItem {
  id: number;
  userId: number;
  nickname: string;
  categoryId: number;
  /** 关卡 id（stage_story.id） */
  storyId: number;
  stageTitle: string;
  status: string;
  turnCount: number;
  goalReached: boolean;
  cleared: boolean;
  showTranslation: boolean;
  translationUsed: boolean;
  messageCount: number;
  startedAt: string;
  endedAt: string | null;
}

/** 后台-会话详情（含完整消息）。 */
export interface StageSessionAdminDetail extends Omit<StageSessionAdminItem, 'messageCount'> {
  goal: string;
  summary: string | null;
  messages: Array<{
    id: number;
    role: string;
    speaker: string | null;
    contentEn: string;
    contentZh: string | null;
    createdAt: string;
  }>;
}
