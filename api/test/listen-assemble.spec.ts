// DTO 用了 class-validator 装饰器，模块加载即求值——需 reflect-metadata 兜底
import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import type { CheckinService } from '../src/modules/client/checkin/checkin.service.js';
import type { GamifyService } from '../src/modules/client/gamify/gamify.service.js';
import type { StageService } from '../src/modules/client/stage/stage.service.js';
import type { FileService } from '../src/common/file/file.service.js';
import { ANSWER_MODES } from '../src/modules/client/questions/dto.js';
import { XP_RULES } from '../src/modules/client/gamify/gamify.service.js';
import { QuestionsService } from '../src/modules/client/questions/questions.service.js';

/**
 * 盲听选词（listen_assemble）口径：
 * 1. 必须在 ANSWER_MODES 白名单里——否则全局 ValidationPipe 会静默剥离 mode，用户以为在选词其实按默写给经验；
 * 2. 经验按盲听约八成发放（首次 8 / 复习 4 / 答错 1），低于盲听默写（10 / 5 / 2）；
 * 3. 判分口径与默写一致（服务端按 normalizeAnswer 比对，不单独放宽）。
 */

function fakePrisma(options: { hasRecord: boolean; nextReviewAt: Date | null }) {
  return {
    sentence: {
      findFirst: vi.fn().mockResolvedValue({
        id: 1117n,
        sentenceEn: 'I will call you as soon as I arrive.',
        alternateAnswers: null,
        translationZh: '我一到就会给你打电话。',
        ipa: null,
        imageFileId: 0n,
        categoryId: 4n,
        category: { name: '餐饮美食' },
      }),
    },
    sentenceRecord: {
      count: vi.fn().mockResolvedValue(options.hasRecord ? 1 : 0),
      findFirst: vi
        .fn()
        .mockResolvedValue(options.hasRecord ? { reviewLevel: 1, nextReviewAt: options.nextReviewAt } : null),
      create: vi.fn().mockResolvedValue({ id: 900n }),
    },
    sentenceFavorite: { findUnique: vi.fn().mockResolvedValue(null) },
  } as unknown as PrismaService;
}

function buildService(prisma: PrismaService) {
  const checkin = {
    getToday: vi.fn().mockResolvedValue({ doneCount: 1, completed: false, date: '2026-12-26' }),
    recordAnswer: vi.fn().mockResolvedValue(undefined),
  } as unknown as CheckinService;
  const gamify = {
    awardXp: vi.fn().mockResolvedValue(true),
    checkAchievements: vi.fn().mockResolvedValue([]),
  } as unknown as GamifyService;
  const fileService = { findById: vi.fn().mockResolvedValue(null) } as unknown as FileService;
  const stage = { recordAnswer: vi.fn().mockResolvedValue(undefined) } as unknown as StageService;
  return new QuestionsService(prisma, fileService, checkin, gamify, stage);
}

const CORRECT = 'I will call you as soon as I arrive.';

describe('盲听选词（listen_assemble）', () => {
  it('ANSWER_MODES 含 listen_assemble，否则提交时 mode 会被静默剥离', () => {
    expect(ANSWER_MODES).toContain('listen_assemble');
  });

  it('首次答对给 8 XP（低于盲听默写的 10）', async () => {
    const service = buildService(fakePrisma({ hasRecord: false, nextReviewAt: null }));
    const result = await service.answer(21, 1117, { userAnswer: CORRECT, elapsedMs: 1000, mode: 'listen_assemble' });

    expect(result.isCorrect).toBe(true);
    expect(result.xpEarned).toBe(XP_RULES.answer_correct_first_listen_assemble);
    expect(result.xpEarned).toBe(8);
  });

  it('复习答对给 4 XP、答错给 1 XP', async () => {
    const past = new Date(Date.now() - 60_000);
    const reviewService = buildService(fakePrisma({ hasRecord: true, nextReviewAt: past }));
    const review = await reviewService.answer(21, 1117, {
      userAnswer: CORRECT,
      elapsedMs: 1000,
      mode: 'listen_assemble',
    });
    expect(review.xpEarned).toBe(XP_RULES.answer_correct_review_listen_assemble);
    expect(review.xpEarned).toBe(4);

    const wrongService = buildService(fakePrisma({ hasRecord: false, nextReviewAt: null }));
    const wrong = await wrongService.answer(21, 1117, {
      userAnswer: 'totally wrong',
      elapsedMs: 1000,
      mode: 'listen_assemble',
    });
    expect(wrong.isCorrect).toBe(false);
    expect(wrong.xpEarned).toBe(XP_RULES.answer_wrong_listen_assemble);
    expect(wrong.xpEarned).toBe(1);
  });

  it('同一答案用盲听默写（listen）仍拿满额 10 XP（证明差异来自模式而非判分放宽）', async () => {
    const service = buildService(fakePrisma({ hasRecord: false, nextReviewAt: null }));
    const result = await service.answer(21, 1117, { userAnswer: CORRECT, elapsedMs: 1000, mode: 'listen' });
    expect(result.xpEarned).toBe(10);
  });
});
