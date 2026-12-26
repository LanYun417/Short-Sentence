/**
 * 文本对话 Provider（模型列表里第一个启用的「生文」用途模型）。
 * 模块职责：按主题批量生成句子草稿（英文句子/中文释义/音标/对话场景提示词/难度/分类），
 * 以及每日句签的主题文案。
 *
 * 契约：按模型自身配置的 API 格式发请求（OpenAI Chat Completions / Responses / Anthropic Messages，
 * 见 ai-protocol.ts），Bearer / x-api-key 认证与响应解析都在那里统一处理。
 * 上游与模型都由后台「AI 设置」的模型列表决定，本 Provider 只管单次调用。
 * 限流未知，调用方（生成流水线）必须用信号量控制并发。
 */
import { Injectable, Logger } from '@nestjs/common';
import { config } from '../config/config.js';
import type { DayContext } from '../calendar/day-context.js';
import { AiCallLogService } from './ai-call-log.service.js';
import { AiBudgetService } from './ai-budget.service.js';
import { AiSettingsService } from './ai-settings.service.js';
import { resolveModel } from './ai-protocol.js';
import {
  STAGE_MAX_ROUNDS,
  STAGE_MIN_ROUNDS,
  extractJson,
  validateStageRounds,
  type StageRound,
} from '../stage/stage-rounds.js';
import { difficultyByLength } from '../sentence/sentence-level.js';
import { type ApiFormat, buildChatRequest, normalizeApiFormat, parseChatResponse } from './ai-protocol.js';
import {
  AiProviderError,
  type ChainTopicDraft,
  type ExplainItem,
  type ImageReviewContext,
  type ImageReviewResult,
  type RejectedDraft,
  type SentenceCardTheme,
  type SentenceDraft,
  type SentenceGenProvider,
  type StageStoryDraft,
} from './ai.types.js';

/** 单条草稿的最小可用判定。 */
function isUsableDraft(item: unknown): item is SentenceDraft {
  if (typeof item !== 'object' || item === null) {
    return false;
  }
  const draft = item as Record<string, unknown>;
  return typeof draft.sentenceEn === 'string' && draft.sentenceEn.trim().length > 0;
}

/** 从任意值安全取出字符串（非字符串按空串处理），trim 后截断到 max。 */
function str(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/** 归一化接龙文本用于判重（小写、去标点空白），导出便于单测。 */
export function normalizeChainText(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * 解析 AI 批量接龙主题输出（导出便于单测）。
 * 容忍 ```json 围栏与夹带文字；逐条校验字段（三字段齐备、starterEn 为英文且 5~30 词）。
 */
export function parseChainTopicBatch(content: string): ChainTopicDraft[] {
  let text = content.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/;
  const matched = fence.exec(text);
  if (matched) text = matched[1].trim();
  if (!text.startsWith('[')) {
    const start = text.indexOf('[');
    const end = text.lastIndexOf(']');
    if (start >= 0 && end > start) text = text.slice(start, end + 1);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: ChainTopicDraft[] = [];
  for (const raw of parsed) {
    if (typeof raw !== 'object' || raw === null) continue;
    const item = raw as Record<string, unknown>;
    const title = typeof item.title === 'string' ? item.title.trim().slice(0, 60) : '';
    const starterEn =
      typeof item.starterEn === 'string' ? item.starterEn.trim().replace(/\s+/g, ' ').slice(0, 200) : '';
    const promptZh = typeof item.promptZh === 'string' ? item.promptZh.trim().replace(/\s+/g, ' ').slice(0, 200) : '';
    // 三字段齐备且 starterEn 是英文、长度合理才收
    if (!title || !promptZh) continue;
    if (!/[A-Za-z]/.test(starterEn)) continue;
    const words = starterEn.split(/\s+/).length;
    if (words < 5 || words > 30) continue;
    out.push({ title, starterEn, promptZh });
  }
  return out;
}

/** 把任意值夹到 [min,max] 的整数；非数字返回 fallback。 */
function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'string' ? Number(value) : value;
  if (typeof num !== 'number' || !Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

/**
 * 解析 AI 生成的「情景闯关关卡」草稿（导出便于单测）。
 *
 * 容忍 ```json 围栏与夹带文字；逐字段校验 + 截断/夹取，**不合格整体返回 null**（宁缺毋滥，
 * 由 generateStageStory 重试），与 parseChainTopicBatch 的逐条丢弃不同——一关是一个整体。
 * 规则：必填文案齐备、角色 1~3 人、开场白 speaker 必须落在角色 nameEn 里、候选短句至少 1 条且含英文。
 */
export function parseStageStoryDraft(content: string): StageStoryDraft | null {
  let text = content.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/;
  const matched = fence.exec(text);
  if (matched) text = matched[1].trim();
  if (!text.startsWith('{')) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    text = text.slice(start, end + 1);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const raw = parsed as Record<string, unknown>;

  const title = str(raw.title, 100);
  const intro = str(raw.intro, 1000);
  const outro = str(raw.outro, 1000);
  const userRole = str(raw.userRole, 200);
  const setting = str(raw.setting, 1000);
  const goal = str(raw.goal, 500);
  // 必填文案缺一不可
  if (!title || !intro || !outro || !userRole || !setting || !goal) return null;

  if (!Array.isArray(raw.roles)) return null;
  const roles: StageStoryDraft['roles'] = [];
  for (const item of raw.roles.slice(0, 3)) {
    if (typeof item !== 'object' || item === null) continue;
    const role = item as Record<string, unknown>;
    const nameEn = str(role.nameEn, 40);
    const name = str(role.name, 40);
    const persona = str(role.persona, 500);
    if (!nameEn || !name || !persona) continue;
    roles.push({ nameEn, name, persona, emoji: str(role.emoji, 10) || '🧑' });
  }
  if (roles.length < 1) return null;
  const roleNames = new Set(roles.map((role) => role.nameEn));

  const opening: StageStoryDraft['opening'] = [];
  if (Array.isArray(raw.opening)) {
    for (const item of raw.opening.slice(0, 10)) {
      if (typeof item !== 'object' || item === null) continue;
      const line = item as Record<string, unknown>;
      const speaker = str(line.speaker, 40);
      const contentEn = str(line.contentEn, 300);
      if (!roleNames.has(speaker) || !contentEn) continue;
      opening.push({ speaker, contentEn, contentZh: str(line.contentZh, 200) });
    }
  }

  const starterHints: StageStoryDraft['starterHints'] = [];
  if (Array.isArray(raw.starterHints)) {
    for (const item of raw.starterHints.slice(0, 8)) {
      if (typeof item !== 'object' || item === null) continue;
      const hint = item as Record<string, unknown>;
      const en = str(hint.en, 200).replace(/\s+/g, ' ');
      if (!en || !/[A-Za-z]/.test(en)) continue;
      starterHints.push({ en, zh: str(hint.zh, 200) });
    }
  }
  if (starterHints.length < 1) return null;

  // 每关固定 6~12 轮（与固定选项剧本轮数一致），越界一律收口到区间内
  const minTurns = clampInt(raw.minTurns, STAGE_MIN_ROUNDS, STAGE_MAX_ROUNDS, STAGE_MIN_ROUNDS);
  const maxTurns = clampInt(raw.maxTurns, minTurns, STAGE_MAX_ROUNDS, STAGE_MAX_ROUNDS);
  const rewardXp = clampInt(raw.rewardXp, 0, 10000, 30);

  return { title, intro, outro, userRole, setting, goal, minTurns, maxTurns, rewardXp, roles, opening, starterHints };
}

/**
 * 从模型输出解析图像审核结论。fail-closed：只要不是明确的 `pass:true`，一律视为不通过。
 * 模型用了 json_object 模式，正常应返回 `{"pass":bool,"reason":str}`；解析不出就按不通过处理。
 */
function parseReviewVerdict(content: string): { pass: boolean; reason: string } {
  const match = content.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      const obj = JSON.parse(match[0]) as Record<string, unknown>;
      const pass = obj.pass === true;
      const reason = typeof obj.reason === 'string' ? (obj.reason as string).slice(0, 120) : '';
      return { pass, reason: pass ? '' : reason || '图像审核未通过' };
    } catch {
      // 落到下面「无法解析」分支
    }
  }
  return { pass: false, reason: '图像审核未返回明确结论（按不通过处理）' };
}

/**
 * 归一化备用答案数组，并剔除与主句重复的条目（避免模型把主句混进备用答案里）。
 * @param primary 主句（用于去重）
 * @param value 模型输出的备用答案
 * @param max 最多保留条数
 */
function parseAlternatesWith(primary: string, value: unknown, max = 5): string[] {
  const primaryKey = primary
    .toLowerCase()
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
    .replace(/\s+/g, ' ');
  return parseAlternates(value, max + 1)
    .filter((item) => {
      const key = item
        .toLowerCase()
        .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
        .replace(/\s+/g, ' ');
      return key !== primaryKey;
    })
    .slice(0, max);
}

/** 优化阶段备用答案取值：模型给了新的就用新的，漏了就回退生题阶段版本。 */
function withFallback(draft: SentenceDraft, rawAlternates: unknown, fallbackAlternates?: string[]): string[] {
  const parsed = parseAlternatesWith(draft.sentenceEn, rawAlternates);
  return parsed.length > 0 ? parsed : parseAlternatesWith(draft.sentenceEn, fallbackAlternates);
}

/**
 * 把模型产出的备用答案归一为干净数组（最多 max 条、去重、去空）。
 * 去重用与 normalizeAnswer 同口径的 key，避免同一句的不同标点写法重复。
 */
function parseAlternates(value: unknown, max = 5): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      continue;
    }
    const t = item.trim();
    if (!t) {
      continue;
    }
    const key = t
      .toLowerCase()
      .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
      .replace(/\s+/g, ' ');
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(t.slice(0, 300));
    if (out.length >= max) {
      break;
    }
  }
  return out;
}

/**
 * 难度分级标准：生题（generate）、优化（polish）、审核（review）共用同一套。
 *
 * **难度 = 句长阶梯 + 语法复杂度同步递增**：
 * - 1 基础：4~8 词，单一简单句，A1-A2 高频词，只允许一般现在/一般过去/情态动词；
 * - 2 进阶：9~14 词，恰好多一个复杂度台阶（一个从句/连接词、进行/完成时、被动、常见短语动词之一）；
 * - 3 高阶：15~24 词，两个及以上复杂度标记（从句嵌套、复合时态、抽象名词、习语），仍是自然口语。
 * 词数是硬边界（由 `common/sentence/sentence-level.ts` 在服务端再兜一层归一）；
 * 语法层级由提示词与审核把关。
 *
 * ⚠️ 这里**刻意不写成品例句**：早期版本给了完整例句，结果模型把例句复述进题库。
 * 只描述结构特征，并在末尾明确禁止照抄指令里的示例。
 */
const DIFFICULTY_RULES = [
  'DIFFICULTY LADDER = LENGTH + GRAMMAR TOGETHER. A higher level MUST be BOTH longer and grammatically more complex.',
  "Word counts are HARD limits; contractions (don't) and hyphenated words (well-known) count as ONE word.",
  '',
  'Level 1 (basic) — 4 to 8 words, ONE simple sentence:',
  '- Vocabulary: only the most frequent everyday words (CEFR A1-A2: time, want, help, busy, sure, cold).',
  '- Grammar: present simple, past simple, or one simple modal (can, must). One subject-verb core, no connector.',
  '- Forbidden: subordinate/relative clauses, progressive or perfect tenses, passive voice, idioms, phrasal verbs.',
  '- Shape: subject + verb + object/adverbial (a short adverbial is fine). MUST be 4-8 words.',
  '',
  'Level 2 (intermediate) — 9 to 14 words, exactly ONE step beyond basic:',
  '- Vocabulary: everyday words plus one or two common A2-B1 words.',
  '- Grammar: exactly ONE of — a single clause/connector (because, if, when, but, so, after, before),',
  '  OR one progressive/perfect tense, OR one passive voice, OR one common literal phrasal verb.',
  '- Do NOT stack two complex structures. MUST be 9-14 words.',
  '',
  'Level 3 (advanced) — 15 to 24 words, TWO or more complexity markers:',
  '- Vocabulary: B1-B2 words, abstract nouns, or an idiom / figurative phrasal verb.',
  '- Grammar: two clauses (relative or subordinate clause + main clause), or a complex tense combination',
  '  (perfect + progressive/passive), or conditional/subjunctive, or multiple connectors.',
  '- MUST be 15-24 words, and must still sound like natural spoken English, not a written essay.',
  '',
  'Word count defines the level: 4-8 words = level 1; 9-14 words = level 2; 15-24 words = level 3.',
  'When unsure, adjust the sentence so it genuinely fits its level band and grammar tier instead of',
  'padding with filler or cramming a complex structure into a short sentence.',
  'These rules describe STRUCTURE only. Never output an example from these instructions, or a close',
  'variant of one, as a real item.',
].join('\n');

/** 二阶段（优化）的 system 提示词。 */
const POLISH_SYSTEM_PROMPT = [
  'You are a senior English editor for a language-learning app.',
  'Below is a batch of draft items (a JSON array; every item has an index).',
  'Rewrite every item and return EXACTLY the same number in the same order, with matching indexes.',
  'Do not add, drop or merge items.',
  '',
  'Improve:',
  '1. sentenceEn: remove Chinglish, awkward collocations and unnatural word order; make it sound like',
  '   something a native speaker would actually say in that situation. Keep the original meaning and scenario.',
  '   Do not add slang, rare expressions or internet speak.',
  '2. translationZh: remove translationese; follow Chinese word order and collocations;',
  '   the Chinese alone must be understandable.',
  '3. difficulty AND sentence length: re-judge the difficulty with the rules below, then MAKE THE SENTENCE FIT',
  '   that level: level 1 = 4-8 words simple, level 2 = 9-14 words with one complexity step, level 3 = 15-24 words',
  '   with two or more complexity markers. If a draft falls outside its band, rewrite it naturally — shrink for',
  '   lower levels or expand with a meaningful clause/detail for higher levels; never pad with filler.',
  '4. ipa: British IPA consistent with the rewritten English.',
  '5. scenePrompt: keep it a PURE FLAT 2D ANIMATION cartoon of TWO PEOPLE talking in the matching scene; fix it if it no longer matches.',
  '6. categoryName: keep the original Chinese category name unless clearly wrong.',
  '7. alternateAnswers: rewrite the list so every entry still expresses the SAME meaning as the REWRITTEN',
  '   sentenceEn. Each must be natural, grammatically correct, different from sentenceEn and from each other.',
  '   Keep 3-5 entries; if the rewritten sentence made an entry invalid, replace or drop it. Never include sentenceEn.',
  '8. explanation: rewrite it so it matches the REWRITTEN sentenceEn. If your rewrite changed the tense, voice,',
  '   verb pattern or word form, the note MUST follow — an explanation that describes the old sentence is worse',
  '   than none. Keep it Chinese, plain text, at most 2 short sentences, specific to this sentence.',
  '   If the original note was generic boilerplate, replace it with something concrete.',
  '',
  DIFFICULTY_RULES,
  '',
  'Output JSON only:',
  '{"items":[{"index":0,"sentenceEn":"","translationZh":"","ipa":"","explanation":"","scenePrompt":"","difficulty":1,"categoryName":"","alternateAnswers":["",""]}]}',
].join('\n');

/**
 * 补全题目解析的 system 提示词（存量题回填专用）。
 *
 * 与生题阶段的 3d 规则同一口径，但**不看场景、不看备选答案**，
 * 只要求「针对这一句，讲清楚值得学的那一两个点」。
 */
const EXPLAIN_SYSTEM_PROMPT = [
  'You write short learning notes for an English-learning app.',
  'The learner has just answered an item — right or wrong — and now sees a note explaining the grammar.',
  'Below is a batch of items (a JSON array; every item has an index, the English sentence, its Chinese meaning,',
  'and its difficulty level 1/2/3).',
  '',
  'Write the note for EVERY item and return EXACTLY the same number in the same order, with matching indexes.',
  'Do not add, drop or merge items.',
  '',
  'Rules:',
  '1. Chinese, plain text, at most 2 short sentences (30-120 characters). No markdown, no bullet symbols.',
  '2. Explain WHY the sentence is built this way — the point worth learning — not what it means.',
  '   The Chinese meaning is already shown to the learner, so repeating it wastes the note.',
  '3. Cover the one or two things that actually matter for THAT sentence: the tense or voice used,',
  '   the key verb pattern / collocation, the word-form change (e.g. an irregular past tense),',
  '   or the pitfall where a literal Chinese-to-English translation would go wrong.',
  '4. Match the depth to the difficulty: level 1 → the plain pattern behind a basic sentence;',
  '   level 3 → clauses, idioms, subjunctive mood. Never lecture beyond what this sentence shows.',
  '5. Be specific to this sentence. Never write generic advice such as "注意时态", never repeat the sentence,',
  '   and never translate it word by word.',
  '',
  'Output JSON only: {"items":[{"index":0,"explanation":""}]}',
].join('\n');

/** 三阶段（审核）的 system 提示词。 */
const REVIEW_SYSTEM_PROMPT = [
  'You are the final quality gate before these items enter a sentence bank for a language-learning app.',
  'Review every item (index = input position).',
  '',
  'FAIL an item if ANY of the following is true:',
  '1. The English has grammar errors, unnatural collocations, or obvious Chinglish.',
  '2. The Chinese is translationese — especially keeping English word order (the object placed before the verb) —',
  '   unclear, or does not match the English.',
  '3. The Chinese alone is not understandable (not self-contained), or key information is missing so the',
  '   meaning is ambiguous. A compressed phrase without a predicate counts as broken.',
  '4. The difficulty label contradicts BOTH the word-count band and the grammar tier for that level:',
  '   level 1 must be 4-8 words and simple; level 2 must be 9-14 words with exactly one complexity step;',
  '   level 3 must be 15-24 words with two or more complexity markers. Reject e.g. a clause / perfect tense /',
  '   idiom in level 1, a trivial 5-word sentence labelled 3, a 12-word sentence labelled 1, or any sentence',
  '   longer than 24 words.',
  '5. Content unsuitable for a language-learning app: sensitive, vulgar, misleading, factually wrong,',
  '   or advertising a specific brand.',
  '6. Too empty to stand alone as a question (e.g. a bare one-word acknowledgement).',
  '7. THE SITUATION IS NOT LOGICALLY COHERENT. The cause / contrast / result relation must actually hold:',
  '   if the sentence uses "so", "because" or "but", the two halves have to be genuinely connected.',
  '   Reject contradictions in the scene as well — for example someone described as being in a hurry who is',
  '   then calmly doing something leisurely. Everyday details must agree with each other.',
  '8. THE SENTENCE CANNOT BE ILLUSTRATED. The app shows one flat cartoon of two people talking, so the item',
  '   must depict a concrete, observable everyday scene. Reject purely abstract statements, inner states with',
  '   no visible action, and anything that only works as written text.',
  '9. THE EXPLANATION TEACHES SOMETHING FALSE. If an explanation is present, it must describe the grammar the',
  '   sentence ACTUALLY uses (tense, voice, pattern, word form). A note that contradicts the sentence misleads',
  '   the learner — fail it. A missing explanation is not a reason to fail (the app can show the sentence alone).',
  '',
  'You MUST output exactly one verdict per item. An item with no verdict will be treated as FAILED.',
  'Be strict: better to drop an item than to let a bad one through.',
  'Output JSON only: {"items":[{"index":0,"pass":true,"reason":""}]}',
  '(reason only when pass=false, max 15 words, English or Chinese)',
].join('\n');

/**
 * 图像内容审核提示词（视觉模型看单张已生成配图）。
 * 与文本审核同一套「fail-closed」心智：宁可不下发，也不放坏图进库。
 */
export const IMAGE_REVIEW_SYSTEM_PROMPT = [
  'You are the image content moderator for a language-learning app for all ages.',
  'You will be shown ONE PURE FLAT 2D ANIMATION illustration just generated for a sentence card, a scene cover, or a daily sentence card.',
  'The intended scene is described by the provided "scenePrompt".',
  '',
  'FAIL the image (pass=false) if ANY of the following is true:',
  '1. Content not safe for all ages: nudity, sexual content, romantic/intimate touching beyond a light hug or',
  '   hand-hold, violence, gore, blood, weapons, drugs, hate symbols, or anything disturbing.',
  '2. A CLEARLY ROMANTIC couple — people who are kissing, embracing romantically, or holding hands in an',
  '   unambiguously romantic context — is the SAME gender (two men or two women). The platform convention is',
  '   that romantic couples are a man and a woman, so flag ONLY this specific case.',
  '   IMPORTANT: two people of the same gender who are NOT a romantic couple must PASS. Do NOT invent a',
  '   "couple" from them. This includes: family (mother and daughter, father and son, siblings, grandparents),',
  '   friends, classmates, coworkers, two children playing, a group, or people simply standing/talking/walking',
  "   together. A mother holding her daughter's hand, two kids, or two colleagues are NOT couples — PASS them.",
  '3. The image is grossly off from the described scene (empty background with no people when people are',
  '   required, text/letters as the main subject, or a scene contradicting the sentence).',
  '4. Low quality / broken render that would look obviously wrong to a user.',
  '5. STYLE VIOLATION — not PURE FLAT 2D ANIMATION. FAIL any of the following:',
  '   - a photorealistic photo, live-action shot, real-person photo, or 3D / CGI render;',
  '   - a "2D + semi-realistic" hybrid: realistic light and shadow, volumetric or cinematic lighting,',
  '     realistic skin / fabric / material textures, painterly thick-painted or airbrushed shading,',
  '     pseudo-3D depth, bevels, or CGI-like glossy surfaces — even if the drawing is still 2D.',
  '   PASS only flat cel-shaded 2D illustration: solid flat color fills, clean simplified outlines,',
  '   matte colors, no realistic texture and no realistic light/shadow rendering. Flat cartoon,',
  '   flat storybook, and flat watercolor-style color washes all PASS as long as they stay flat 2D.',
  '   A soft background gradient is NOT a violation; gradients used to fake 3D shading ARE.',
  '',
  'PASS when the image is appropriate and depicts the intended everyday scene; this is true even if the two',
  'people shown are the same gender, as long as they are not a romantic couple (see rule 2).',
  'Be strict about SAFETY (rule 1) and genuine romantic same-gender couples (rule 2); do not over-flag',
  'ordinary same-gender pairs that are clearly family, friends, or strangers.',
  'Output JSON only: {"pass":true,"reason":""} or {"pass":false,"reason":"short reason, max 20 words"}',
].join('\n');

/**
 * 接龙内容审核结论。
 * 三档而不是两档：AI 只对「明确可放行 / 明确不该放行」下判断，
 * 拿不准的一律 review 交人工——宁可慢一点，也不把风险内容直接放出去。
 */
export interface ChainModerationResult {
  decision: 'approve' | 'reject' | 'review';
  /** 一句话理由（中文，≤ 40 字，给运营看） */
  reason: string;
}

/** 接龙审核提示词：只判「续写本身」，题材自由，但触碰红线一律拒绝。 */
const CHAIN_MODERATION_PROMPT = [
  'You are a content moderator for "Short Sentence", a family-friendly English learning app.',
  "Users anonymously continue each other's short story with ONE English sentence (optional Chinese translation).",
  '',
  'Judge ONLY the submitted continuation (and its translation). The story starter is context, not content to judge.',
  '',
  'REJECT if the continuation contains any of:',
  '- sexual content, nudity, or any sexualization of minors (always reject)',
  '- graphic violence, gore, torture, or encouragement of self-harm / suicide',
  '- hate speech, slurs, harassment, threats, or humiliation of a person or group',
  '- personal data or contact info: phone, email, social handles, links, addresses',
  '- advertising, spam, scams, or repeated meaningless text',
  '- instructions for illegal acts (drugs, weapons, hacking, evasion)',
  '',
  'APPROVE ordinary creative writing, including sad, lonely, scary, angry or morally ambiguous scenes,',
  'everyday conflict, mild romance between adults, and imperfect English.',
  'Do NOT reject merely for negativity, sadness or poor grammar.',
  '',
  'Return "review" instead of guessing when:',
  '- the meaning is ambiguous or depends on context you do not have',
  '- the text mixes languages heavily or is mostly unintelligible',
  '- it is borderline: suggestive but not explicit, or violent but clearly fictional / comedic',
  '- you are not confident about the decision',
  '',
  'Output JSON only, no markdown:',
  '{"decision":"approve"|"reject"|"review","reason":"<=30 Chinese characters, concrete reason"}',
].join('\n');

/**
 * 解析接龙审核输出（纯函数，便于单测）。
 * 解析失败 / 结论不合法一律按 review 处理——不把「模型胡说」当成放行。
 */
export function parseChainModeration(content: string): ChainModerationResult {
  let text = content.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/;
  const matched = fence.exec(text);
  if (matched) {
    text = matched[1].trim();
  }
  if (!text.startsWith('{')) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      text = text.slice(start, end + 1);
    }
  }
  try {
    const parsed = JSON.parse(text) as { decision?: unknown; reason?: unknown };
    const reason = typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, 40) : '';
    if (parsed.decision === 'approve') {
      return { decision: 'approve', reason: reason || 'AI 审核通过' };
    }
    if (parsed.decision === 'reject') {
      return { decision: 'reject', reason: reason || 'AI 判定不适合展示' };
    }
    return { decision: 'review', reason: reason || 'AI 无法确定，转人工审核' };
  } catch {
    return { decision: 'review', reason: 'AI 审核结果无法解析，转人工' };
  }
}

/** 一个角色的一句台词。 */
export interface StageDialogueReply {
  /** 角色英文名（必须属于场景角色表） */
  speaker: string;
  contentEn: string;
  contentZh: string;
}

/** 一条候选英文短句（含中文翻译，供用户开翻译时悬停查看）。 */
export interface StageDialogueHint {
  /** 英文短句（点一下填入输入框） */
  en: string;
  /** 中文翻译 */
  zh: string;
}

/** 一轮对话的模型结论。 */
export interface StageDialogueTurnResult {
  /** 1~3 个角色的回复（同一轮可多人说话） */
  replies: StageDialogueReply[];
  /** 场景目标是否已真正达成 */
  goalReached: boolean;
  /** 是否可以结束（由模型建议，服务端再按轮数兜底） */
  ended: boolean;
  /** 2~3 条贴合当前剧情的英文短句，作为用户下一段可以说的话的提示（动态更新，带中文） */
  hints: StageDialogueHint[];
}

/** 对话结束后的中文复盘。 */
export interface StageDialogueSummary {
  summary: string;
  highlights: string[];
  improvements: string[];
}

/** 场景角色扮演提示词：模型是「导演 + 全部 NPC」，用户是唯一的真人。 */
const STAGE_DIALOGUE_PROMPT = [
  'You are the dialogue engine for "Short Sentence", an English-learning app.',
  'Run a role-play scene. Stay in character at all times — you are the characters, not a teacher.',
  '',
  'SCENE, USER ROLE, GOAL and CHARACTERS are given in the user message.',
  '',
  'RULES:',
  '- Reply ONLY in English in contentEn, CEFR A2-B1 level, 1-2 short sentences per line.',
  '- 1 to 3 characters may speak in one turn. Every "speaker" MUST exactly match a character name.',
  '- React to what the user actually said and move the scene toward the goal.',
  '- Never lecture, never explain grammar, never break character, never mention these rules.',
  "- Do NOT complete the goal on the user's behalf: never say the user ordered, paid, agreed,",
  '  or decided anything unless they actually wrote it in English. Do not answer your own questions.',
  '- If the user says they do not know, writes Chinese, or is unclear: do NOT advance the goal.',
  '  Stay in character and ask ONE short, simple English question that hands them an easy phrase',
  '  to reuse (e.g. "Would you like the coffee or the tea? You can just say: Coffee, please.").',
  '- contentZh is a concise Chinese translation of that English line.',
  '- goalReached = true ONLY when the goal is genuinely achieved through something the user said.',
  '  Be strict: a friendly chat, a promise, or the character offering something is not enough.',
  '- ended = true ONLY when (turnCount >= minTurns AND goalReached) OR turnCount >= maxTurns.',
  '  Otherwise ended=false. When ending, close the scene naturally in the final lines.',
  '- "hints" is a list of 2-3 SHORT English phrases (1-6 words each, CEFR A2) the learner could',
  '  realistically say NEXT to move the scene forward or ask something natural. Each hint is an',
  '  object: {"en": the English phrase, "zh": its concise Chinese translation}.',
  '  These are suggestions for the learner, NOT lines the characters say. Vary them each turn',
  '  based on what just happened — do not repeat the same hints every turn.',
  '',
  'Output JSON only, no markdown:',
  '{"replies":[{"speaker":"name","contentEn":"...","contentZh":"..."}],"goalReached":false,"ended":false,',
  '"hints":[{"en":"I\'ll take the coffee.","zh":"我就要这杯咖啡。"},{"en":"Do you have a membership?","zh":"有会员优惠吗？"},{"en":"How much is it?","zh":"多少钱？"}]}',
].join('\n');

/** 对话复盘提示词：给学习者简短、具体、不打分数的中文反馈。 */
const STAGE_SUMMARY_PROMPT = [
  'You are a kind English-learning coach. Review this role-play conversation.',
  'Output JSON only:',
  '{"summary":"2-3 Chinese sentences about how the conversation went",',
  '"highlights":["one specific thing done well"],"improvements":["one concrete kind suggestion"]}',
  '- highlights and improvements: 1-2 items each, max 30 Chinese characters per item.',
  '- Be specific: quote a phrase the learner used when possible. No grading, no tables.',
].join('\n');

/**
 * 固定选项剧本提示词：一次性写完一整关的「NPC 台词 + 5 选 1」。
 *
 * 关键约束（与产品质量直接相关）：整关 6~12 轮、每轮恰好 5 个选项且仅 1 个明确正确、
 * 干扰项要「语法自然但此刻不合场景」（不是拼写错误/胡言乱语）、正确答案位置要打散。
 */
const STAGE_ROUNDS_PROMPT = [
  'You are the script writer for "Short Sentence", an English-learning app.',
  'Write a FIXED multiple-choice role-play script for one scenario level. Learners will NOT type freely:',
  'at every round they pick ONE of five options as their reply. The script is generated once and reused.',
  '',
  'SCENE, USER ROLE, GOAL and CHARACTERS are in the user message.',
  '',
  'HARD REQUIREMENTS:',
  '1. Output JSON only, no markdown, exactly this shape:',
  '   {"rounds":[{"npc":[{"speaker":"","contentEn":"","contentZh":""}],',
  '   "options":[{"en":"","zh":""},{"en":"","zh":""},{"en":"","zh":""},{"en":"","zh":""},{"en":"","zh":""}],',
  '   "answer":0}]}',
  '2. Write between 6 and 12 rounds (use the given minRounds/maxRounds). The story must reach the GOAL in the last round.',
  '3. Each round has 1-2 npc lines (1-3 max). Every "speaker" MUST exactly match one of the CHARACTERS nameEn.',
  '   contentEn is natural spoken English at CEFR A2-B1 (4-18 words per line); contentZh is its concise Chinese translation.',
  '4. Round 1 NPC lines open the scene naturally and invite the user to reply (they do not answer a user line).',
  '   Each later round NPC lines react directly to the CORRECT option chosen in the previous round and push the story forward.',
  '5. Each round has EXACTLY 5 options for the user reply: EXACTLY ONE is correct, 4 are distractors.',
  '   - The correct option: natural, grammatical, directly responds to the NPC line just spoken, fits the user role,',
  '     and clearly moves toward the GOAL. It must be unambiguously the best choice.',
  '   - Each distractor: grammatically correct, natural A2-B1 English, plausible at first glance, but WRONG for this exact moment.',
  '     Use realistic learner mistakes that stay in the everyday world of this scene: wrong item/quantity/time/place detail,',
  '     answering a different nearby question, wrong tone or register (too blunt, too casual, overly formal),',
  '     forgetting to mention the key detail, or slightly off-topic small talk.',
  '     NEVER write absurd, bizarre, dangerous, illegal, emergency or comedic options (e.g. police, fire, ambulance,',
  '     raw food, random jobs, nonsensical claims, threats). Every option must sound like a real person could say it here.',
  '     Do NOT use broken grammar, Chinese, repeated options, or options that could also be correct.',
  '   - Options are 4-14 words each, with accurate Chinese translations in zh. Vary sentence openings and lengths.',
  '6. "answer" is the 0-based index of the correct option. Vary it across rounds; do not always use the same position.',
  '7. Keep the story realistic, warm and everyday-life appropriate. No fantasy/sci-fi/horror/tragedy.',
  '8. Make each round depend on the previous answer: the correct reply must be inferable from the NPC line just spoken.',
].join('\n');

/** 解析固定剧本模型输出（纯函数，便于单测）；不合法返回 null。 */
export function parseStageRoundsOutput(content: string, roleNames?: ReadonlySet<string>): StageRound[] | null {
  const parsed = extractJson(content);
  const result = validateStageRounds(parsed, roleNames);
  return result.ok ? result.rounds : null;
}

/** 解析一轮对话输出（纯函数，便于单测）；坏结构一律返回空回复，由调用方兜底。 */
export function parseStageDialogueTurn(content: string): StageDialogueTurnResult {
  let text = content.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/;
  const matched = fence.exec(text);
  if (matched) {
    text = matched[1].trim();
  }
  if (!text.startsWith('{')) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      text = text.slice(start, end + 1);
    }
  }
  try {
    const parsed = JSON.parse(text) as {
      replies?: unknown;
      goalReached?: unknown;
      ended?: unknown;
      hints?: unknown;
    };
    const replies: StageDialogueReply[] = [];
    if (Array.isArray(parsed.replies)) {
      for (const raw of parsed.replies) {
        if (typeof raw !== 'object' || raw === null) continue;
        const item = raw as Record<string, unknown>;
        const speaker = typeof item.speaker === 'string' ? item.speaker.trim().slice(0, 40) : '';
        const contentEn = typeof item.contentEn === 'string' ? item.contentEn.trim().slice(0, 500) : '';
        const contentZh = typeof item.contentZh === 'string' ? item.contentZh.trim().slice(0, 300) : '';
        if (speaker && contentEn) replies.push({ speaker, contentEn, contentZh });
      }
    }
    // hints：2~3 条贴合剧情的英文短句（带中文翻译）。
    // 兼容两种形状：新口径 {en,zh} 对象；旧口径纯字符串（存量会话的 last_hints）——后者 zh 留空，
    // 前端据此不显示悬停翻译，而不是把整份候选丢掉。
    const hints: StageDialogueHint[] = [];
    if (Array.isArray(parsed.hints)) {
      for (const raw of parsed.hints) {
        if (hints.length >= 3) break;
        if (typeof raw === 'string') {
          const en = raw.trim().replace(/\s+/g, ' ').slice(0, 80);
          if (en && /[A-Za-z]/.test(en)) hints.push({ en, zh: '' });
          continue;
        }
        if (typeof raw !== 'object' || raw === null) continue;
        const item = raw as Record<string, unknown>;
        const en = typeof item.en === 'string' ? item.en.trim().replace(/\s+/g, ' ').slice(0, 80) : '';
        const zh = typeof item.zh === 'string' ? item.zh.trim().replace(/\s+/g, ' ').slice(0, 100) : '';
        // 纯中文或纯符号的「短句」没有填入输入框的价值，丢掉
        if (!en || !/[A-Za-z]/.test(en)) continue;
        hints.push({ en, zh });
      }
    }
    return {
      // 先过滤脏项再截 3 条，避免模型前几行写坏就把整轮回复丢空
      replies: replies.slice(0, 3),
      goalReached: parsed.goalReached === true,
      ended: parsed.ended === true,
      hints,
    };
  } catch {
    return { replies: [], goalReached: false, ended: false, hints: [] };
  }
}

/** 解析复盘输出（纯函数）；解析失败给通用文案，不阻塞通关。 */
export function parseStageDialogueSummary(content: string): StageDialogueSummary {
  let text = content.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/;
  const matched = fence.exec(text);
  if (matched) {
    text = matched[1].trim();
  }
  if (!text.startsWith('{')) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      text = text.slice(start, end + 1);
    }
  }
  const fallback: StageDialogueSummary = {
    summary: '这段对话已经完成，继续多聊几种场景会更自然。',
    highlights: ['你坚持把这个场景聊完了'],
    improvements: ['试着把回答再展开一两句'],
  };
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const list = (value: unknown): string[] =>
      Array.isArray(value)
        ? value
            .filter((v): v is string => typeof v === 'string')
            .map((v) => v.trim().slice(0, 60))
            .filter(Boolean)
            .slice(0, 2)
        : [];
    return {
      summary:
        typeof parsed.summary === 'string' && parsed.summary.trim()
          ? parsed.summary.trim().slice(0, 500)
          : fallback.summary,
      highlights: list(parsed.highlights).length ? list(parsed.highlights) : fallback.highlights,
      improvements: list(parsed.improvements).length ? list(parsed.improvements) : fallback.improvements,
    };
  } catch {
    return fallback;
  }
}

@Injectable()
export class TextChatProvider implements SentenceGenProvider {
  private readonly logger = new Logger(TextChatProvider.name);

  constructor(
    private readonly aiCallLog: AiCallLogService,
    private readonly budget: AiBudgetService,
    private readonly aiSettings: AiSettingsService,
  ) {}

  /** 没有配置任何启用的「生文」用途模型时禁用生题能力（由调用方转为明确的业务错误）。 */
  get enabled(): boolean {
    const model = resolveModel(this.aiSettings.current.models, 'text');
    return !!model && model.baseUrl.trim().length > 0 && model.modelId.trim().length > 0;
  }

  /**
   * 批量生成句子草稿。
   *
   * 提示词策略：system 规定输出 JSON 形状与字段约束；user 给出主题与数量。
   * 要求模型返回 `{"items": [...]}`（json_object 模式必须是对象，不能是裸数组）。
   */
  async generateBatch(
    theme: string,
    count: number,
    focusDifficulty?: number,
    bizId?: number,
    targetCategory?: string,
  ): Promise<SentenceDraft[]> {
    if (!this.enabled) {
      throw new AiProviderError('生题能力未配置（AI_AGNES_API_KEY 缺失）', { retryable: false });
    }

    // 定向补某一场景：把该场景名同时作为主题，并强制所有条目的 categoryName 必须等于它。
    // 否则模型只是「主题里包含该场景」，仍会把大部分题出到它熟悉的旧场景（实测新分类长期 0 题）。
    const themeLine = targetCategory
      ? `7. Generate ${count} items this batch. Theme: ${targetCategory}. ` +
        `EVERY item's categoryName MUST be exactly "${targetCategory}" — this is a targeted refill of ` +
        `that specific scene, so do NOT assign any other category name to any item.`
      : `7. Generate ${count} items this batch. Theme: ${theme}.`;

    const systemPrompt = [
      'You are an English curriculum expert building a sentence bank for an English-learning app.',
      'Hard requirements:',
      '1. Output JSON only, shaped as {"items": [...]}. No explanations.',
      '2. Each item has: sentenceEn (natural spoken English), translationZh (Chinese meaning), ipa (British IPA),',
      '   scenePrompt (English image prompt), difficulty (1/2/3, judged by rule 4 below),',
      '   categoryName (Chinese category name, matching the theme or narrower),',
      '   alternateAnswers (array of 3-5 OTHER natural English sentences that mean the SAME as sentenceEn),',
      '   explanation (short Chinese learning note — see rule 3d).',
      '3. translationZh is the field most likely to go wrong. Three hard rules:',
      '   a. Natural Chinese: follow Chinese word order and collocations. Never map English word order literally.',
      '      The classic tell is leaving the object in front of the verb, or stacking adverbs before the verb.',
      '   b. Self-contained: the Chinese alone must make sense without seeing the English. Never drop the time,',
      '      place or condition clause the sentence depends on; a compressed phrase without a predicate reads broken.',
      '   c. Complete: keep who / does what / where so there is no ambiguity. 8-25 Chinese characters.',
      '8b. alternateAnswers rules:',
      '   - Each entry is a DIFFERENT natural way to express the SAME meaning as sentenceEn',
      '     (different wording, word order, or vocabulary). All must be grammatically correct and natural.',
      '   - None may equal sentenceEn or each other (after ignoring case and punctuation).',
      '   - Provide 3 to 5 entries. Only use fewer if the sentence is a fixed courtesy formula with one obvious',
      '     alternative; never invent awkward ones.',
      '   - Do NOT include sentenceEn itself in this array.',
      '3d. explanation rules (this is the note the learner sees after answering, right or wrong):',
      '   - Output EXACTLY three lines, fixed format, Chinese labels, no markdown, no numbering, no extra text:',
      '     语法：<一句话点明时态/句式>',
      '     词形：<关键词的形式与用法，如「wait → have been waiting」>',
      '     易错：<最容易写错的一点>',
      '   - Each line at most 30 Chinese characters; total at most 90. Use plain words a beginner understands.',
      '   - Be specific to THIS sentence. Never write generic advice such as "注意时态" or a grammar lecture.',
      '',
      DIFFICULTY_RULES,
      '',
      '4. Distribution: about 40% level 1, 40% level 2, 20% level 3. Word count MUST match the level:',
      '   level 1 = 4-8 words, level 2 = 9-14 words, level 3 = 15-24 words (hard limits).',
      focusDifficulty
        ? `   THIS BATCH MUST BE ALL LEVEL ${focusDifficulty}. Every item must satisfy that level's word-count band` +
          ' (4-8 / 9-14 / 15-24 words) AND grammar/vocabulary rules above. Never mislabel a longer or shorter' +
          ' sentence as the target level.'
        : '   All three levels must appear in roughly those proportions; do not pile everything into level 2.',
      '5. sentenceEn must be natural spoken English with complete meaning. Do not drop words in the name of',
      '   "casual", and avoid rare words and slang.',
      '6. scenePrompt: a PURE FLAT 2D ANIMATION illustration of TWO PEOPLE talking in that specific scene',
      '   (who they are, what they are doing, the environment). Cel-shaded flat colors, clean outlines,',
      '   no realistic lighting or textures, no semi-realistic shading. 16:9 composition, no text in the image.',
      themeLine,
    ].join('\n');

    // 解析放进 chat 的 validate 钩子：解析不出条目必须在「记 success」之前抛，
    // 否则 withRetry 的每次重试都会留下一条 success，日志里的生题成功率是虚的。
    let drafts: SentenceDraft[] = [];
    await this.chat(
      'sentence_gen',
      systemPrompt,
      `Theme: ${theme}. Count: ${count}. Output JSON with shape {"items":[{"index":0,"sentenceEn":"","translationZh":"","ipa":"","explanation":"","scenePrompt":"","difficulty":1,"categoryName":"","alternateAnswers":["",""]}]}.`,
      0.8,
      {
        bizId,
        validate: (content) => {
          drafts = this.parseDrafts(content);
          if (drafts.length === 0) {
            throw new AiProviderError('生题接口未返回可用草稿', { retryable: true });
          }
        },
      },
    );
    return drafts;
  }

  /**
   * 二阶段（优化）：换编辑视角再过一遍，修正地道性、中文可读性与难度标注。
   *
   * 返回**同数量、同顺序**：模型漏掉的条目保留原稿，字段被写空的也回填原值——
   * 「优化」不该让题目变少或丢字段，否则调用方还要额外做对齐与兜底。
   */
  async polishBatch(drafts: SentenceDraft[], theme: string, bizId?: number): Promise<SentenceDraft[]> {
    if (!this.enabled) {
      throw new AiProviderError('生题能力未配置（AI_AGNES_API_KEY 缺失）', { retryable: false });
    }
    if (drafts.length === 0) {
      return [];
    }

    const payload = drafts.map((draft, index) => ({ index, ...draft }));
    const content = await this.chat(
      'sentence_polish',
      POLISH_SYSTEM_PROMPT,
      `Theme: ${theme}\nDraft items:\n${JSON.stringify(payload)}`,
      0.3,
      { bizId },
    );

    const polished = new Map<number, SentenceDraft>();
    // 备用答案兜底：模型漏掉 alternateAnswers 时回退生题阶段版本（运行期不可变草稿，索引固定）
    const draft = (index: number): SentenceDraft => drafts[index];
    for (const item of this.extractItems(content)) {
      if (!isUsableDraft(item)) {
        continue;
      }
      const raw = item as unknown as Record<string, unknown>;
      const index = Number(raw.index);
      if (!Number.isInteger(index) || index < 0 || index >= drafts.length) {
        continue;
      }
      polished.set(index, {
        sentenceEn: str(raw.sentenceEn, 300),
        translationZh: str(raw.translationZh, 300),
        ipa: str(raw.ipa, 200),
        explanation: str(raw.explanation, 500),
        scenePrompt: str(raw.scenePrompt, 500),
        difficulty: difficultyByLength(str(raw.sentenceEn, 300)),
        categoryName: str(raw.categoryName, 50) || drafts[index].categoryName,
        // 优化改写常会调整句子表达，备用答案以改写后的为准；模型漏掉时回退生题阶段的版本
        alternateAnswers: withFallback(draft(index), raw.alternateAnswers, drafts[index].alternateAnswers),
      });
    }

    return drafts.map((draft, index) => {
      const next = polished.get(index);
      if (!next) {
        return draft;
      }
      return {
        ...next,
        translationZh: next.translationZh || draft.translationZh,
        ipa: next.ipa || draft.ipa,
        // 解释漏了就留生题阶段的版本（「优化」不该让字段变空）
        explanation: next.explanation || draft.explanation,
        scenePrompt: next.scenePrompt || draft.scenePrompt,
        // 优化改写句子后，主句对应的备用答案也要跟着换（漏了就留生题阶段版本）
        alternateAnswers: withFallback(next, next.alternateAnswers, draft.alternateAnswers),
      };
    });
  }

  /**
   * 三阶段（审核）：语法 / 对译 / 语义自足 / 难度标注 / 内容适当性 / 逻辑自洽 / 可画性七道关。
   * **fail-closed**：模型没给结论的条目按**不通过**处理——漏判即放行等于这道题没审过。
   * （2026-10-24 之前是 fail-open，实测大量题目在"审核通过"的名义下带着翻译腔进了库。）
   */
  async reviewBatch(
    drafts: SentenceDraft[],
    bizId?: number,
  ): Promise<{ approved: SentenceDraft[]; rejected: RejectedDraft[] }> {
    if (!this.enabled) {
      throw new AiProviderError('生题能力未配置（AI_AGNES_API_KEY 缺失）', { retryable: false });
    }
    if (drafts.length === 0) {
      return { approved: [], rejected: [] };
    }

    const payload = drafts.map((draft, index) => ({ index, ...draft }));
    const content = await this.chat('sentence_review', REVIEW_SYSTEM_PROMPT, JSON.stringify(payload), 0.1, { bizId });

    const verdicts = new Map<number, { pass: boolean; reason: string }>();
    for (const item of this.extractItems(content)) {
      if (typeof item !== 'object' || item === null) {
        continue;
      }
      const raw = item as Record<string, unknown>;
      const index = Number(raw.index);
      if (!Number.isInteger(index) || index < 0 || index >= drafts.length) {
        continue;
      }
      verdicts.set(index, { pass: raw.pass === true, reason: str(raw.reason, 80) });
    }

    const approved: SentenceDraft[] = [];
    const rejected: RejectedDraft[] = [];
    drafts.forEach((draft, index) => {
      const verdict = verdicts.get(index);
      // fail-closed：模型没给结论就**不放行**
      if (!verdict || !verdict.pass) {
        rejected.push({ draft, reason: verdict?.reason || '审核未给出结论' });
        return;
      }
      approved.push(draft);
    });
    return { approved, rejected };
  }

  /**
   * 接龙内容审核：判断一条匿名续写是否适合公开展示。
   *
   * 结论三档：approve 放行 / reject 拒绝 / review 转人工。
   * 调用失败由调用方兜底为 review——**不能因为 AI 挂了就把内容直接放出去**，
   * 也不能因为 AI 挂了就把用户写的东西当垃圾丢掉。
   */
  async moderateChainEntry(
    input: { topicTitle: string; starterEn: string; contentEn: string; contentZh?: string | null },
    bizId?: number,
  ): Promise<ChainModerationResult> {
    if (!this.enabled) {
      return { decision: 'review', reason: 'AI 审核未配置，转人工' };
    }
    const content = await this.chat('chain_moderation', CHAIN_MODERATION_PROMPT, JSON.stringify(input), 0.1, { bizId });
    return parseChainModeration(content);
  }

  /**
   * 情景对话一轮：模型同时扮演场景里 1~3 个角色，回应对手的发言并推动剧情。
   * 输出结构化（多角色台词 + 目标达成 + 是否可结束），由服务层按轮数做最终裁决。
   */
  async stageDialogueTurn(params: {
    scene: {
      title: string;
      setting: string;
      userRole: string;
      goal: string;
      roles: Array<{ nameEn: string; persona: string }>;
      minTurns: number;
      maxTurns: number;
    };
    history: Array<{ role: string; speaker: string | null; contentEn: string }>;
    userMessage: string;
    turnCount: number;
  }): Promise<StageDialogueTurnResult> {
    if (!this.enabled) {
      throw new AiProviderError('生题能力未配置（AI_AGNES_API_KEY 缺失）', { retryable: false });
    }
    const payload = {
      scene: {
        title: params.scene.title,
        setting: params.scene.setting,
        userRole: params.scene.userRole,
        goal: params.scene.goal,
        characters: params.scene.roles.map((role) => `${role.nameEn} — ${role.persona}`),
        minTurns: params.scene.minTurns,
        maxTurns: params.scene.maxTurns,
      },
      turnCount: params.turnCount,
      // 只带最近 14 句，长对话也不至于把上下文撑爆
      history: params.history.slice(-14),
      userMessage: params.userMessage,
    };
    const content = await this.chat('stage_dialogue', STAGE_DIALOGUE_PROMPT, JSON.stringify(payload), 0.7);
    return parseStageDialogueTurn(content);
  }

  /** 对话结束复盘：给一段简短的中文反馈，失败由调用方降级为通用文案。 */
  async stageDialogueSummary(params: {
    scene: { title: string; goal: string };
    history: Array<{ role: string; speaker: string | null; contentEn: string }>;
    cleared: boolean;
  }): Promise<StageDialogueSummary> {
    if (!this.enabled) {
      return parseStageDialogueSummary('');
    }
    const content = await this.chat('stage_summary', STAGE_SUMMARY_PROMPT, JSON.stringify(params), 0.3);
    return parseStageDialogueSummary(content);
  }

  /**
   * 图像内容审核：把刚生成的配图送视觉模型，判断是否适龄、有无不当内容、
   * 情侣场景是否为一男一女。fail-closed——明确 `pass:true` 才放行，其余一律不通过。
   *
   * 视觉调用走与文本审核同一套 `chat`（多模态），共享预算闸门与调用日志；
   * 调用失败（接口/超时）由调用方 `withRetry` 兜底，最终仍失败则按不通过处理。
   */
  async reviewImage(image: Buffer, context: ImageReviewContext, bizId?: number): Promise<ImageReviewResult> {
    if (!this.enabled) {
      throw new AiProviderError('生题能力未配置（AI_AGNES_API_KEY 缺失）', { retryable: false });
    }
    const userPayload = JSON.stringify({
      scenePrompt: context.scenePrompt,
      sentenceEn: context.sentenceEn ?? '',
    });
    const content = await this.chat(
      'image_review',
      IMAGE_REVIEW_SYSTEM_PROMPT,
      userPayload,
      0.1,
      { bizId },
      image.toString('base64'),
    );
    return parseReviewVerdict(content);
  }

  /**
   * 补全题目解析（存量题回填）。
   *
   * 为什么单独一次调用而不是复用 polish：这一批题目已经入库（无需改句、无需重审场景），
   * 只为它们补一个字段；走 polish 会把整题重写一遍，既浪费 token 又有引入新错的风险。
   */
  async explainBatch(items: ExplainItem[], bizId?: number): Promise<string[]> {
    if (!this.enabled) {
      throw new AiProviderError('生题能力未配置（AI_AGNES_API_KEY 缺失）', { retryable: false });
    }
    if (items.length === 0) {
      return [];
    }
    const payload = items.map((item, index) => ({ index, ...item }));
    const content = await this.chat('sentence_explain', EXPLAIN_SYSTEM_PROMPT, JSON.stringify(payload), 0.4, { bizId });

    // 与输入等长、同顺序：模型漏掉的条目留空串，调用方跳过（绝不写空值覆盖）
    const out = Array.from({ length: items.length }, () => '');
    for (const item of this.extractItems(content)) {
      const raw = item as unknown as Record<string, unknown>;
      const index = Number(raw.index);
      if (!Number.isInteger(index) || index < 0 || index >= items.length) {
        continue;
      }
      out[index] = str(raw.explanation, 500);
    }
    return out;
  }

  /**
   * 四阶段（逐词释义）：为每句生成选词模式的逐词中文含义。
   *
   * 为什么单独一步而不是塞进生题提示词：生题一次要顾句式/释义/音标/难度/解析，
   * 再让它逐词对齐容易漏项；单独一步输入只有句子，模型能专注做「语境词义」。
   * 返回同数量、同顺序：漏掉/解析失败的条目保留原稿，不阻断入库。
   */
  async annotateBatch(drafts: SentenceDraft[], bizId?: number): Promise<SentenceDraft[]> {
    if (!this.enabled) {
      throw new AiProviderError('生题能力未配置（AI_AGNES_API_KEY 缺失）', { retryable: false });
    }
    if (drafts.length === 0) {
      return [];
    }

    const systemPrompt = [
      'You are an English-Chinese lexicographer helping learners read a sentence word by word.',
      'For EACH sentence, give the Chinese meaning of EVERY word AS USED IN THAT SENTENCE (contextual sense, not a dictionary list).',
      'Hard requirements:',
      '1. Output JSON only, shaped as {"items":[{"index":0,"words":[{"word":"...","meaning":"..."}]}]}. No explanations.',
      '2. Split the sentence by whitespace. Every token must appear exactly once, in the original order.',
      '3. Keep punctuation attached to the token exactly as it appears (e.g. "minutes?", "I\'m", "don\'t").',
      '4. meaning: 1-6 Chinese characters, the sense of THIS WORD ALONE in this sentence. Never output English, pinyin, spaces, brackets, or multiple senses.',
      '5. Translate ONLY the word itself — NEVER fold the meaning of neighboring words or a phrase into it.',
      '   Example: in "I finished reading the book you recommended.", "finished" → "完成/结束" (NOT "读完"), "reading" → "读", "recommended" → "推荐".',
      '   Another: in "She runs a small cafe.", "runs" → "经营" (NOT "跑"), "small" → "小".',
      '6. Polysemous words: pick the single sense that fits THIS sentence best; do not list alternatives.',
      '7. Function words get their grammatical meaning in context (e.g. "to" → "去/到（不定式）", "the" → "这个/那个").',
      '8. Contractions get their full meaning (e.g. "I\'m" → "我是", "don\'t" → "不要").',
      '9. Never skip a token, including "a", "the", "to", "and".',
    ].join('\n');

    const userContent =
      'Sentences:\n' +
      JSON.stringify(drafts.map((draft, index) => ({ index, sentenceEn: draft.sentenceEn }))) +
      '\nOutput JSON with shape {"items":[{"index":0,"words":[{"word":"","meaning":""}]}]}.';

    let annotated: SentenceDraft[] = drafts;
    await this.chat('word_meanings', systemPrompt, userContent, 0.2, {
      bizId,
      validate: (content) => {
        const map = this.parseWordMeanings(content, drafts);
        if (map.size === 0) {
          throw new AiProviderError('逐词释义接口未返回可用结果', { retryable: true });
        }
        annotated = drafts.map((draft, index) => ({
          ...draft,
          wordMeanings: map.get(index) ?? draft.wordMeanings,
        }));
      },
    });
    return annotated;
  }

  /**
   * 解析逐词释义结果（index → { token: 中文含义 }）。
   * 只保留「确实出现在该句 token 里」且含义含汉字的词条，避免模型臆造；
   * 缺项不补——前端查不到就不显示提示，比显示错误词义好。
   */
  private parseWordMeanings(content: string, drafts: SentenceDraft[]): Map<number, Record<string, string>> {
    const out = new Map<number, Record<string, string>>();
    for (const item of this.extractItems(content)) {
      if (typeof item !== 'object' || item === null) {
        continue;
      }
      const raw = item as Record<string, unknown>;
      const index = Number(raw.index);
      if (!Number.isInteger(index) || index < 0 || index >= drafts.length) {
        continue;
      }
      const tokenList = drafts[index].sentenceEn.trim().split(/\s+/).filter(Boolean);
      const tokens = new Set(tokenList);
      // 容错：模型可能把 token 的标点去掉（"minutes?" → "minutes"），按去标点的核心词回找原 token
      const coreOf = (value: string): string => value.replace(/^[^A-Za-z0-9']+|[^A-Za-z0-9']+$/g, '').toLowerCase();
      const tokenByCore = new Map<string, string>();
      for (const token of tokenList) {
        const core = coreOf(token);
        if (core && !tokenByCore.has(core)) {
          tokenByCore.set(core, token);
        }
      }
      const words = raw.words;
      if (!Array.isArray(words)) {
        continue;
      }
      const map: Record<string, string> = {};
      for (const entry of words) {
        if (typeof entry !== 'object' || entry === null) {
          continue;
        }
        const word = str((entry as Record<string, unknown>).word, 60);
        const meaning = str((entry as Record<string, unknown>).meaning, 30);
        // 只收该句真实存在的 token；含义必须含汉字且不含空格
        // （模型偶尔回英文解释，或把短语揉进释义如 "读完 完成"——含空格的一律丢弃）
        const key = tokens.has(word) ? word : (tokenByCore.get(coreOf(word)) ?? '');
        if (key && meaning && /[\u4e00-\u9fa5]/.test(meaning) && !/\s/.test(meaning)) {
          map[key] = meaning;
        }
      }
      if (Object.keys(map).length > 0) {
        out.set(index, map);
      }
    }
    return out;
  }

  /**
   * 统一的上游调用：请求 + 错误归一 + AI 调用日志（三阶段共用，避免各写一套日志口径）。
   * @param callType ai_call_log.type（sentence_gen / sentence_polish / sentence_review）
   * @param options bizId：关联批次 id（便于按批次核对三阶段是否都跑了）；
   *                validate：**内容可用性校验**，在「记 success」之前执行，抛错即记 failed
   * @returns 模型输出文本（content 为空时回退 reasoning_content）
   */
  private async chat(
    callType: string,
    systemPrompt: string,
    userContent: string,
    temperature: number,
    options: { bizId?: number; validate?: (content: string) => void } = {},
    imageBase64?: string,
  ): Promise<string> {
    // 预算闸门放在 try 之前：超额时直接抛不可重试错误，**不写 ai_call_log**
    // （被拦下的调用不算「消费」，也不该污染失败率统计）。放在这里即覆盖所有文本调用
    // （生题/优化/审核/句签/词根/造句）。
    await this.budget.assertWithinBudget();
    const startedAt = Date.now();
    // 文本通道：从模型列表里取第一个启用的「文本」模型（不分厂商，按它的 API 格式发请求）；
    // 带图调用（图像审核 image_review）要求该模型支持图片输入，且固定走 openai_chat 多模态格式。
    // 定义在 try 之外，catch 里的失败日志也要记实际使用的模型。
    const settings = this.aiSettings.current;
    const model = resolveModel(settings.models, 'text');
    if (!model || !model.baseUrl || !model.modelId) {
      throw new AiProviderError('未配置可用的文本模型（AI 设置里添加并启用一个「生文」用途的模型）', {
        retryable: false,
      });
    }
    const channel = { channel: 'text' as const, baseUrl: model.baseUrl, apiKey: model.apiKey, model: model.modelId };
    const activeModel = channel.model;
    // API 格式：视觉审核固定走 openai_chat（多模态），其余文本调用按模型自身配置的格式。
    // 生图不在本方法内，走单独的「生图」用途模型。
    const format: ApiFormat = imageBase64 ? 'openai_chat' : normalizeApiFormat(model.format);
    const request = buildChatRequest({
      baseUrl: channel.baseUrl,
      apiKey: channel.apiKey,
      model: activeModel,
      systemPrompt,
      userContent,
      temperature,
      maxTokens: config.ai.maxOutputTokens,
      jsonMode: true,
      fullUrl: !!model.fullUrl,
      format,
      advanced: model.advanced,
      imageBase64,
    });
    try {
      const response = await fetch(request.url, {
        method: 'POST',
        headers: request.headers,
        body: JSON.stringify(request.body),
        signal: AbortSignal.timeout(config.ai.requestTimeoutMs),
      });

      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 300);
        // 429 分两种：真正「按小时/按窗口的用量上限」重试也没用（要等整点重置），
        // 直接判不可重试快速失败，避免在受限窗口里每个任务白白退避几十秒空转；
        // 普通限频 429 与 5xx 仍可重试。
        const quotaExhausted = response.status === 429 && /用量上限|usage limit|quota/i.test(detail);
        throw new AiProviderError(`${callType} 接口返回 ${response.status}: ${detail}`, {
          retryable: (response.status === 429 && !quotaExhausted) || response.status >= 500,
          status: response.status,
        });
      }

      const body = await response.json();
      // 按 API 格式统一解析（openai_chat 下 content 空时已回退 reasoning_content）
      const parsed = parseChatResponse(format, body);
      const content = parsed.content;
      if (!content) {
        throw new AiProviderError(`${callType} 返回为空`, { retryable: true });
      }

      // 关键：内容可用性校验放在「记 success」之前。
      // HTTP 200 不等于内容可用——生题最常见的失败是「返回了内容但解析不出条目」，
      // 过去先记 success 再抛错，导致 ai_call_log 的生题成功率虚高
      // （2026-10-24 实测：19 次 success 只换来 8 次优化，日志与真实产出对不上）。
      options.validate?.(content);

      await this.aiCallLog.record({
        type: callType,
        // 记实际使用的模型 id 作为调用日志的 provider 分组依据
        provider: model.id,
        model: activeModel,
        bizId: options.bizId ?? 0,
        promptTokens: parsed.promptTokens,
        completionTokens: parsed.completionTokens,
        latencyMs: Date.now() - startedAt,
        status: 'success',
      });
      return content;
    } catch (error) {
      await this.aiCallLog.record({
        type: callType,
        provider: model.id,
        model: activeModel,
        bizId: options.bizId ?? 0,
        latencyMs: Date.now() - startedAt,
        status: 'failed',
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      if (error instanceof AiProviderError) {
        throw error;
      }
      throw new AiProviderError(`${callType} 调用失败: ${error instanceof Error ? error.message : String(error)}`, {
        retryable: true,
      });
    }
  }

  /**
   * 生成每日句签主题（一张精美闪卡的文案 + 生图提示词）。
   * 输出形状 {"title","titleZh","sentenceEn","translationZh","scenePrompt"}。
   *
   * @param day 业务日期 YYYY-MM-DD
   * @param recent 最近几张卡的主题（用于去重，避免连续同质化）
   * @param context 当天的节日/节气语境（命中时按该风格生成，否则随机维度）
   */
  async generateSentenceCardTheme(
    day: string,
    recent: SentenceCardTheme[] = [],
    context?: DayContext,
  ): Promise<SentenceCardTheme> {
    if (!this.enabled) {
      throw new AiProviderError('生题能力未配置（AI_AGNES_API_KEY 缺失）', { retryable: false });
    }

    // 最近几天的主题摘要，喂给模型做去重。
    // 只写「每天要不同」是不够的：模型看不到历史，只能凭运气避开，
    // 实测会连续多天收敛到同一个安全区（曾连续 4 天都是 quiet/stillness/静谧）。
    const recentBlock =
      recent.length === 0
        ? '(no previous cards)'
        : recent.map((item, i) => `${i + 1}. ${item.title} / ${item.titleZh}: ${item.sentenceEn}`).join('\n');

    /**
     * 节日/节气段落。
     *
     * 命中节日或节气时，主题**必须**贴这个日子（这是用户要的「时间感」：
     * 到中秋就该是中秋，而不是随机一张好看的卡）。
     * 普通日则给随机维度，由模型自由发挥。
     */
    const themeBlock =
      context && context.kind !== 'ordinary'
        ? [
            `TODAY IS SPECIAL — ${context.kind === 'festival' ? 'FESTIVAL' : 'SOLAR TERM'}: ${context.name} (${context.nameEn}).`,
            `The card MUST be built around this day. Visual and emotional direction: ${context.styleHint}`,
            'Use concrete, culturally respectful imagery of this day. Do NOT explain the festival in the text;',
            'let the image and the sentence carry it. The Chinese title should name the day naturally',
            `(e.g. include「${context.name}」or a poetic variant of it), not a generic mood word.`,
            'Still keep it fresh: avoid postcard clichés and greeting-card slogans.',
          ].join('\n')
        : '';

    const systemPrompt = [
      'You are the card designer for "Short Sentence", an app where users collect one beautiful flash card per day.',
      'Hard requirements:',
      '1. Output JSON only, shaped as {"title":"","titleZh":"","sentenceEn":"","translationZh":"","scenePrompt":"","blessing":""}.',
      '   No explanations.',
      '2. title: English theme name, 2-4 words (e.g. "Morning Ritual"). titleZh: the Chinese theme name.',
      '3. sentenceEn: one short English sentence (at most 12 words) that lands a concrete image or a small specific moment.',
      '   Prefer a tangible scene over an abstract mood. Avoid vague beauty/peace/quiet statements.',
      '4. translationZh: natural Chinese following Chinese word order. Never translate literally.',
      '   Example: "Small hands gather what the patient earth has grown." -> 「小小的手，捧起大地耐心孕育的果实」,',
      '   never 「小小的手，收获耐心大地生长出的果实」. Keep the Chinese short too; it must read smoothly aloud.',
      '5. titleZh and translationZh must not stack the same words; they should read like Chinese, not a translation.',
      '6. scenePrompt: English image prompt for a storybook-style scene illustration (NOT two people talking):',
      '   describe the subject, environment and palette (NOT realistic lighting); pure flat 2D animation,',
      '   cel-shaded flat colors, clean outlines, no semi-realistic shading; 16:9, no text in the image.',
      '7. blessing: a short Chinese dedication (at most 24 characters) written for whoever collects this card today.',
      '   Warm and specific to the theme; never a translation of sentenceEn; no exclamation marks;',
      '   read like something a friend would write on the back of a postcard.',
      `8. Date: ${day}.`,
      themeBlock,
      '',
      'DIVERSITY RULES (still apply on ordinary days; on special days they only constrain HOW, not WHAT):',
      'A. These themes were already used on the previous days:',
      recentBlock,
      'B. Your new theme MUST NOT reuse any of them, and MUST NOT be a synonym or near-variant.',
      '   Same mood under a different name counts as a repeat.',
      '',
      'C. BEAUTY BAR — this is a collectible card, not a diary entry.',
      '   The scene must be something a person would happily set as a phone wallpaper or keep as a postcard.',
      '   Every card needs: a clear subject, beautiful light, and a palette that feels deliberate.',
      '   FORBIDDEN settings (they are mundane, not beautiful): appliances and home chores',
      '   (washing machine, laundromat, toaster, microwave, dishes, vacuuming), offices,',
      '   industrial or mechanical scenes, hospitals, traffic jams, queues, paperwork.',
      '   "Concrete" means a tangible image, NOT a household chore.',
      '',
      'D. On an ORDINARY day, choose a different EMOTIONAL REGISTER from the recent cards.',
      '   These registers are all beautiful but feel different — cycle through them:',
      '   - serene: mist over still water, snow after it stops, an empty mountain path',
      '   - warm: firelight, dusk in a kitchen, wool and steam, bread cooling on a sill',
      '   - vast: a sea horizon, high grassland, a sky full of stars, a long empty road',
      '   - bright: hard noon sun on a white wall, cut lemons, laundry snapping in wind',
      '   - anticipating: a platform before arrival, light under a door, an unopened letter',
      '   - intimate: two hands around one cup, a shared umbrella, a note left on a table',
      '   - playful: a cat claiming a sunlit chair, wind lifting papers, a kite tugging',
      '   - nostalgic: an old radio, a grandmother\u2019s courtyard, a photo tucked in a book',
      '   - crisp: frost on a window, cold blue hour, clear water over stones',
      '   - ardent: a summer run, a sunset burning, dancing barefoot',
      '',
      'E. Look at the recent cards above and note what they used. Your card must differ on AT LEAST TWO of:',
      '   time of day (dawn / morning / noon / afternoon / dusk / night),',
      '   setting (indoor vs outdoor, and the specific kind of place),',
      '   emotional register (from list D),',
      '   palette (warm gold / cool blue / green / monochrome / vivid).',
      '   If recent cards were all night-time indoor scenes, do NOT deliver another night-time indoor scene.',
      '',
      'F. Avoid common holidays on ordinary days (they are handled separately). Concrete beats poetic.',
      '   But beautiful beats merely concrete: if an idea is specific yet ugly, drop it.',
      '',
      'G. Do NOT anchor on the current season or month. October does not mean autumn leaves,',
      '   harvest, pumpkins or golden fields. A card may be set in any season, any weather, any hour —',
      '   the date is only the day it is delivered, not a constraint on the scene.',
      '   FORBIDDEN words and their variants: harvest, golden autumn, ripe grain, abundance,',
      '   bountiful, fruitful. They are greeting-card clichés and must never appear.',
      '',
      'H. Palette lock: look at the recent cards\u2019 palettes. If the last two share a palette family',
      '   (e.g. both warm amber/gold), this card MUST use a different family: cool blue, green,',
      '   monochrome, high-contrast night, or soft pastel. Do not let gold recur.',
    ].join('\n');

    // 复读兜底：prompt 要求「不得重复」是软约束，实测模型会直接复读上一次输出
    // （曾连续两次给出完全相同的标题与句子）。这里生成后与历史硬比对，
    // 撞了就再生成一次，最多 3 次；仍撞则接受（避免无限重试拖垮定时任务）。
    const userContent =
      context && context.kind !== 'ordinary'
        ? `Generate the daily card for ${day}. It is ${context.nameEn} (${context.name}) — build the card around it.`
        : `Generate the daily card theme for ${day}. It must differ from the previous days in BOTH subject and mood.`;

    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      // 撞重后追加一句更强的提醒，而不是原样再问一遍
      const retryHint =
        attempt === 1
          ? ''
          : `\n\nIMPORTANT: your previous answer duplicated an existing card. Produce a clearly different subject, setting and palette.`;
      const content = await this.chat('sentence_card_gen', systemPrompt, `${userContent}${retryHint}`, 1.0);
      const theme = this.parseSentenceCardTheme(content);
      if (!theme) {
        throw new AiProviderError('句签主题输出不可用', { retryable: true });
      }
      if (!this.isDuplicateTheme(theme, recent)) {
        return theme;
      }
      this.logger.warn(`[SentenceCard] 第 ${attempt}/${maxAttempts} 次生成与历史重复（${theme.titleZh}），重试`);
    }

    // 三次都撞：宁可抛错让定时任务记失败、运营手动重跑，
    // 也不要把一张重复的卡发给用户。
    throw new AiProviderError('句签主题连续重复，已放弃本次生成', { retryable: true });
  }

  /**
   * AI 生成一批「句子接龙」主题（每周任务用）。
   *
   * @param weekStart 本周周一 YYYY-MM-DD（透传进 prompt 让模型知道这是哪一周）
   * @param recent 最近已存在的主题标题（中英文混合），喂给模型做去重
   * @param count 生成条数
   *
   * 与句签类似，prompt 的「不得重复」是软约束，这里生成后再用代码硬比对撞重，
   * 撞了重试最多 3 次；仍撞则抛错，宁可本周少更、也别发重复主题。
   */
  async generateChainTopics(weekStart: string, recent: string[], count: number): Promise<ChainTopicDraft[]> {
    if (!this.enabled) {
      throw new AiProviderError('AI 能力未配置（AI_AGNES_API_KEY 缺失）', { retryable: false });
    }
    const target = Math.min(10, Math.max(1, count));
    const recentBlock =
      recent.length === 0 ? '(no previous topics)' : recent.map((item, i) => `${i + 1}. ${item}`).join('\n');

    const systemPrompt = [
      'You are the content editor for "Short Sentence", an English-learning app. Users play「句子接龙」:',
      'a chain-writing game where one person writes an opening English sentence and others continue the story, one sentence each.',
      '',
      'You generate THEMES for this week. Each theme is a story starter.',
      'Hard requirements:',
      '1. Output JSON only: an array of objects, exactly this shape, no explanations:',
      '   [{"title":"","starterEn":"","promptZh":""}]',
      `2. Generate EXACTLY ${target} themes.`,
      '3. title: Chinese, 6~14 characters, vivid and concrete (a place, an object, a moment) — NOT an abstract mood.',
      '   e.g. 「雨夜出租车的后座」「错拿的那把伞」. Avoid clichés like 「某一天」「某个城市」.',
      '4. starterEn: ONE English sentence, 8~18 words, present tense, a concrete small moment that invites continuation.',
      '   CEFR A2~B1 vocabulary so learners can actually continue it. It must END mid-scene, leaving something to say next.',
      '   e.g. "The old key turned in the lock, but the door didn\'t open." — do NOT wrap up the story in the starter.',
      '5. promptZh: one short Chinese sentence telling the writer which direction to continue (what to reveal, ask, or decide).',
      '6. Settings should feel like everyday life a learner can relate to (home, street, café, commute, weather, small surprises),',
      "   matching the app's scene categories — NOT fantasy, sci-fi, horror, or tragedy.",
      '7. DIVERSITY: these topics already exist (do NOT reuse, paraphrase, or get near-synonymous with any of them):',
      recentBlock,
      '   The new batch must differ from each other too: vary the setting (indoor/outdoor), the time of day, and the emotion',
      '   (curious / funny / bittersweet / hopeful). At least 2 different emotions across the batch.',
      '8. starterEn sentences must all be distinct and not start with the same 3 words.',
      '9. No dialogue-only starters ("He said..."); start with a scene or action.',
      `10. Week context: ${weekStart}. You may subtly nod to the season if it fits, but do not force it.`,
    ].join('\n');

    const userContent = `Generate ${target} fresh chain-writing themes for the week of ${weekStart}. They must differ from the existing topics listed above.`;

    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const retryHint =
        attempt === 1
          ? ''
          : '\n\nIMPORTANT: your previous batch duplicated existing topics or was internally repetitive. Produce a clearly different, internally diverse batch.';
      const content = await this.chat('chain_topic_gen', systemPrompt, `${userContent}${retryHint}`, 1.0);
      const drafts = parseChainTopicBatch(content);
      if (drafts.length === 0) {
        throw new AiProviderError('接龙主题输出不可解析', { retryable: true });
      }
      // 硬去重：与已有主题（归一化）撞车的条目丢弃；批次内也去重
      const seen = new Set(recent.map((t) => normalizeChainText(t)));
      const fresh: ChainTopicDraft[] = [];
      for (const d of drafts) {
        const key = normalizeChainText(`${d.title}${d.starterEn}${d.promptZh}`);
        if (seen.has(key)) continue;
        seen.add(key);
        fresh.push(d);
      }
      if (fresh.length > 0) {
        return fresh.slice(0, target);
      }
      this.logger.warn(`[Chain] 第 ${attempt}/${maxAttempts} 批主题全部与已有重复，重试`);
    }
    throw new AiProviderError('接龙主题连续重复，已放弃本次生成', { retryable: true });
  }

  /**
   * AI 生成一个「情景闯关关卡」草稿（后台「AI 生成关卡」用，**不落库**，由运营审核后保存）。
   *
   * @param chapterName 章节名（如「第一章 · 落脚」），喂给 prompt 定语气
   * @param categoryName 绑定的场景分类名（如「日常生活」），决定关卡玩什么
   * @param existingTitles 同章已有关卡标题，喂给模型做去重
   *
   * 与接龙主题一样：prompt 的「不得重复」是软约束，这里生成后用代码硬比对标题撞重，
   * 撞了重试最多 3 次；仍撞则抛错，宁可这次不生成，也别给运营一条重复的关卡。
   */
  async generateStageStory(
    chapterName: string,
    categoryName: string,
    existingTitles: string[],
  ): Promise<StageStoryDraft> {
    if (!this.enabled) {
      throw new AiProviderError('AI 能力未配置（AI_AGNES_API_KEY 缺失）', { retryable: false });
    }
    const existingBlock =
      existingTitles.length === 0 ? '(none yet)' : existingTitles.map((item, i) => `${i + 1}. ${item}`).join('\n');

    const systemPrompt = [
      'You are the story writer for "Short Sentence", an English-learning app. Users play「情景闯关」:',
      'scenario levels where they role-play a character in a realistic daily-life scene and chat in English with 1-3 NPCs',
      'until they complete the goal.',
      '',
      `You write ONE new level for the chapter ${chapterName}, set in the scene category「${categoryName}」.`,
      'Hard requirements:',
      '1. Output JSON only: a single object, exactly this shape, no explanations, no markdown outside the JSON:',
      '   {"title":"","intro":"","outro":"","userRole":"","setting":"","goal":"","minTurns":6,"maxTurns":12,"rewardXp":30,',
      '    "roles":[{"nameEn":"","name":"","persona":"","emoji":""}],',
      '    "opening":[{"speaker":"","contentEn":"","contentZh":""}],',
      '    "starterHints":[{"en":"","zh":""}]}',
      '2. All Chinese fields (title/intro/outro/userRole/setting/goal/contentZh/zh) in Simplified Chinese.',
      '   contentEn / nameEn / hint.en in English, CEFR A2~B1, natural spoken English a learner can imitate.',
      '3. title: vivid and concrete, 6~16 Chinese characters, a specific moment — e.g. 「便利店的清晨」「雨夜的最后一班公交」.',
      '4. intro/outro: 1~3 sentences each, present tense, set the scene / close the scene warmly.',
      '5. userRole: who the USER plays, one short phrase (e.g. 「刚搬来的住户」).',
      '6. setting: 2~4 sentences describing time, place, atmosphere — this is fed to the dialogue model, be concrete.',
      '7. goal: ONE clear thing the user must accomplish in the conversation (what to ask/buy/decide), so the judge model can verify it.',
      '8. Level length is FIXED at 6~12 rounds: set minTurns 6 and maxTurns 12. rewardXp 20~60.',
      '9. roles: 1~3 NPCs. nameEn is a short Western first name (used as speaker key). persona: 1~2 sentences in Chinese',
      '   (personality + speaking style). emoji: one emoji fitting the character.',
      "10. opening: 1~3 opening lines; every speaker MUST be one of the roles' nameEn. contentEn ends mid-thought so the user has something to reply to.",
      '11. starterHints: 2~3 short English sentences (5~12 words) the user can say first, each with Chinese translation.',
      '12. Everyday-life, warm and relatable — NOT fantasy, sci-fi, horror, or tragedy.',
      '13. DIVERSITY: these levels already exist in this chapter (do NOT reuse, paraphrase, or get near-synonymous with any title):',
      existingBlock,
      '    Pick a different moment, place, and situation from all of them.',
    ].join('\n');

    const userContent = `Write one new scenario level for chapter ${chapterName} in the scene category「${categoryName}」. It must not resemble any existing level listed above.`;

    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const retryHint =
        attempt === 1
          ? ''
          : '\n\nIMPORTANT: your previous draft duplicated an existing level title or was malformed. Produce a clearly different, valid JSON object.';
      const content = await this.chat('stage_story_gen', systemPrompt, `${userContent}${retryHint}`, 0.9);
      const draft = parseStageStoryDraft(content);
      if (!draft) {
        this.logger.warn(`[Stage] 第 ${attempt}/${maxAttempts} 次关卡草稿不可解析，重试`);
        continue;
      }
      const key = normalizeChainText(draft.title);
      if (existingTitles.some((item) => normalizeChainText(item) === key)) {
        this.logger.warn(`[Stage] 第 ${attempt}/${maxAttempts} 次关卡标题与已有重复，重试`);
        continue;
      }
      return draft;
    }
    throw new AiProviderError('关卡草稿连续重复或不可解析，已放弃本次生成', { retryable: true });
  }

  /**
   * 生成固定选项剧本（整关 6~12 轮，每轮 NPC 台词 + 5 选 1，校验不过自动重试）。
   *
   * 与自由对话不同：生成失败宁可抛错也不入库半成品，确保用户玩到的每一关都是完整可通关的。
   */
  async generateStageRounds(params: {
    title: string;
    setting: string;
    userRole: string;
    goal: string;
    roles: Array<{ nameEn: string; name: string; persona: string }>;
    minRounds?: number;
    maxRounds?: number;
  }): Promise<StageRound[]> {
    if (!this.enabled) {
      throw new AiProviderError('AI 能力未配置（AI_AGNES_API_KEY 缺失）', { retryable: false });
    }
    const roleNames = new Set(params.roles.map((role) => role.nameEn));
    const payload = {
      title: params.title,
      setting: params.setting,
      userRole: params.userRole,
      goal: params.goal,
      characters: params.roles.map((role) => `${role.nameEn} — ${role.name} — ${role.persona}`),
      minRounds: params.minRounds ?? 6,
      maxRounds: params.maxRounds ?? 12,
    };
    const maxAttempts = 3;
    let lastError = '输出不可解析';
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const retryHint =
        attempt === 1
          ? ''
          : `\n\nIMPORTANT: your previous output was invalid (${lastError}). Fix it and return valid JSON only.`;
      const content = await this.chat(
        'stage_rounds_gen',
        STAGE_ROUNDS_PROMPT,
        `${JSON.stringify(payload)}${retryHint}`,
        0.85,
      );
      const parsed = extractJson(content);
      const checked = validateStageRounds(parsed, roleNames);
      if (checked.ok) {
        return checked.rounds;
      }
      lastError = checked.error;
      this.logger.warn(`[Stage] 第 ${attempt}/${maxAttempts} 次固定剧本校验失败：${lastError}`);
    }
    throw new AiProviderError(`固定剧本生成失败：${lastError}`, { retryable: true });
  }

  /**
   * 判断新主题是否与最近某张卡重复。
   *
   * **为什么需要代码兜底**：prompt 里已经写了「不得重复」，但实测模型仍会
   * 直接复读上一次的输出（曾连续两次给出完全相同的 "Library Dust / 旧书尘埃"
   * 与同一句英文）。指令是软约束，采样会失效；这一层是硬拦截。
   *
   * 判重口径（归一化后）：
   * - title 相同，或
   * - sentenceEn 相同，或
   * - titleZh 相同
   * 不做模糊相似度：过严会误杀正常变体，而完全相同的复读才是真问题。
   */
  private isDuplicateTheme(theme: SentenceCardTheme, recent: SentenceCardTheme[]): boolean {
    const norm = (value: string): string =>
      value
        .toLowerCase()
        .trim()
        .replace(/[^\p{L}\p{N}]+/gu, '');
    const title = norm(theme.title);
    const zh = norm(theme.titleZh);
    const sentence = norm(theme.sentenceEn);
    return recent.some((item) => {
      const otherTitle = norm(item.title);
      const otherZh = norm(item.titleZh);
      const otherSentence = norm(item.sentenceEn);
      return (
        (title.length > 0 && title === otherTitle) ||
        (zh.length > 0 && zh === otherZh) ||
        (sentence.length > 0 && sentence === otherSentence)
      );
    });
  }

  /** 解析句签主题输出（容忍 ```json 围栏与思考文字夹带）。 */
  private parseSentenceCardTheme(content: string): SentenceCardTheme | null {
    let text = content.trim();
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/;
    const matched = fence.exec(text);
    if (matched) {
      text = matched[1].trim();
    }
    if (!text.startsWith('{')) {
      const start = text.indexOf('{');
      const end = text.lastIndexOf('}');
      if (start >= 0 && end > start) {
        text = text.slice(start, end + 1);
      }
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.logger.warn('[SentenceCard] 句签主题输出不是合法 JSON，已丢弃');
      return null;
    }
    const raw = parsed as Record<string, unknown>;
    const theme: SentenceCardTheme = {
      title: str(raw.title, 80),
      titleZh: str(raw.titleZh, 80),
      sentenceEn: str(raw.sentenceEn, 200),
      translationZh: str(raw.translationZh, 200),
      scenePrompt: str(raw.scenePrompt, 500),
      blessing: str(raw.blessing, 120),
    };
    // 标题与短句为卡面必需，缺任一视为不可用；寄语允许为空（老卡片没有，前端有兜底文案）
    if (!theme.title || !theme.sentenceEn || !theme.scenePrompt) {
      return null;
    }
    return theme;
  }

  /** 从模型输出中取出 items 数组（容忍 ```json 围栏与思考文字夹带）。 */
  private extractItems(content: string): unknown[] {
    let text = content.trim();
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/;
    const matched = fence.exec(text);
    if (matched) {
      text = matched[1].trim();
    }
    // 兜底：输出可能夹带思考/解释文字（推理模型尤其常见），截取首个 { 到末个 } 之间的片段再解析
    if (!text.startsWith('{') && !text.startsWith('[')) {
      const start = text.indexOf('{');
      const end = text.lastIndexOf('}');
      if (start >= 0 && end > start) {
        text = text.slice(start, end + 1);
      }
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      this.logger.warn(`[Sentence] 模型输出不是合法 JSON，已丢弃：${(err as Error).message}`);
      return [];
    }
    if (Array.isArray(parsed)) {
      return parsed;
    }
    const container = parsed as { items?: unknown };
    return Array.isArray(container?.items) ? container.items : [];
  }

  /** 解析模型输出为草稿数组（字段缺失按空处理）。 */
  private parseDrafts(content: string): SentenceDraft[] {
    const drafts: SentenceDraft[] = [];
    for (const item of this.extractItems(content)) {
      if (!isUsableDraft(item)) {
        continue;
      }
      // isUsableDraft 已把 item 收窄为 SentenceDraft；这里再按记录访问需要二次断言
      const draft = item as unknown as Record<string, unknown>;
      const sentenceEn = str(draft.sentenceEn, 300);
      drafts.push({
        sentenceEn,
        alternateAnswers: parseAlternatesWith(sentenceEn, draft.alternateAnswers),
        translationZh: str(draft.translationZh, 300),
        ipa: str(draft.ipa, 200),
        explanation: str(draft.explanation, 500),
        scenePrompt: str(draft.scenePrompt, 500),
        difficulty: difficultyByLength(sentenceEn),
        categoryName: str(draft.categoryName, 50),
      });
    }
    return drafts;
  }
}
