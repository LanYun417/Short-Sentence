/**
 * 情景闯关「固定选项剧本」的数据结构与校验（客户端/生成/服务端共用）。
 *
 * 玩法：每关 6~12 轮；每轮 NPC 先说 1~3 句，玩家从固定 5 个选项里选 1 个正确回答。
 * 全部轮次在后台由 AI 预生成并入库，游玩时不调用 AI。
 *
 * 选项的 `answer` 是原始数组下标；客户端拿到的选项会按会话打乱顺序，
 * 回传的仍是原始下标（即选项的 `id`），由服务端比对，正确答案不提前下发。
 */

/** 每轮选项数（固定 5 个，其中 1 个正确）。 */
export const STAGE_OPTION_COUNT = 5;

/** 整关允许答错的上限（第 3 次答错即闯关失败，需重新开始）。 */
export const STAGE_MAX_WRONG = 3;

/** 每关节数范围（与产品约定一致：6~12 轮）。 */
export const STAGE_MIN_ROUNDS = 6;
export const STAGE_MAX_ROUNDS = 12;

/** 一轮里 NPC 的一句台词。 */
export interface StageRoundNpc {
  speaker: string;
  contentEn: string;
  contentZh: string;
}

/** 一个候选回答（英文 + 中文）。 */
export interface StageRoundOption {
  en: string;
  zh: string;
}

/** 一轮：NPC 台词 + 5 个选项 + 正确选项下标。 */
export interface StageRound {
  npc: StageRoundNpc[];
  options: StageRoundOption[];
  answer: number;
}

/** 校验结果。 */
export type StageRoundsValidation = { ok: true; rounds: StageRound[] } | { ok: false; error: string };

/** 取字符串并去首尾空白（非字符串返回空串）。 */
function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 严格校验固定剧本数据（AI 输出 / 后台提交共用）。
 *
 * @param raw 候选数据：`StageRound[]` 或 `{ rounds: StageRound[] }`
 * @param roleNames 本关角色的 nameEn 集合；NPC speaker 必须落在其中
 * @param maxLen 单条文本上限（默认按库字段：英文 300、中文 200）
 */
export function validateStageRounds(
  raw: unknown,
  roleNames?: ReadonlySet<string>,
  maxLen = { en: 300, zh: 200 },
): StageRoundsValidation {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { rounds?: unknown }).rounds)
      ? ((raw as { rounds: unknown[] }).rounds as unknown[])
      : null;
  if (!list) {
    return { ok: false, error: '固定剧本必须是数组（或 { rounds: [...] }）' };
  }
  if (list.length < STAGE_MIN_ROUNDS || list.length > STAGE_MAX_ROUNDS) {
    return { ok: false, error: `轮数需在 ${STAGE_MIN_ROUNDS}~${STAGE_MAX_ROUNDS} 之间（当前 ${list.length}）` };
  }
  const rounds: StageRound[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const rawRound = list[index];
    const where = `第 ${index + 1} 轮`;
    if (!rawRound || typeof rawRound !== 'object' || Array.isArray(rawRound)) {
      return { ok: false, error: `${where}格式不是对象` };
    }
    const record = rawRound as Record<string, unknown>;
    const rawNpc = record.npc;
    if (!Array.isArray(rawNpc) || rawNpc.length < 1 || rawNpc.length > 3) {
      return { ok: false, error: `${where}的 NPC 台词需 1~3 句` };
    }
    const npc: StageRoundNpc[] = [];
    for (const item of rawNpc) {
      if (!item || typeof item !== 'object') {
        return { ok: false, error: `${where}的 NPC 台词格式错误` };
      }
      const line = item as Record<string, unknown>;
      const speaker = text(line.speaker);
      const contentEn = text(line.contentEn);
      const contentZh = text(line.contentZh);
      if (!speaker || !contentEn || !contentZh) {
        return { ok: false, error: `${where}的 NPC 台词必须含 speaker / contentEn / contentZh` };
      }
      if (roleNames && roleNames.size > 0 && !roleNames.has(speaker)) {
        return { ok: false, error: `${where}的 speaker「${speaker}」不在出场角色里` };
      }
      if (contentEn.length > maxLen.en || contentZh.length > maxLen.zh) {
        return { ok: false, error: `${where}的 NPC 台词过长` };
      }
      npc.push({ speaker, contentEn, contentZh });
    }
    const rawOptions = record.options;
    if (!Array.isArray(rawOptions) || rawOptions.length !== STAGE_OPTION_COUNT) {
      return { ok: false, error: `${where}必须恰好 ${STAGE_OPTION_COUNT} 个选项` };
    }
    const options: StageRoundOption[] = [];
    const seen = new Set<string>();
    for (const item of rawOptions) {
      if (!item || typeof item !== 'object') {
        return { ok: false, error: `${where}的选项格式错误` };
      }
      const option = item as Record<string, unknown>;
      const en = text(option.en);
      const zh = text(option.zh);
      if (!en || !zh) {
        return { ok: false, error: `${where}的选项必须含 en / zh` };
      }
      if (!/[A-Za-z]/.test(en)) {
        return { ok: false, error: `${where}的选项「${en}」不含英文` };
      }
      if (en.length > maxLen.en || zh.length > maxLen.zh) {
        return { ok: false, error: `${where}的选项过长` };
      }
      const key = en.toLowerCase().replace(/\s+/g, ' ');
      if (seen.has(key)) {
        return { ok: false, error: `${where}存在重复选项` };
      }
      seen.add(key);
      options.push({ en, zh });
    }
    const answer = record.answer;
    if (typeof answer !== 'number' || !Number.isInteger(answer) || answer < 0 || answer >= STAGE_OPTION_COUNT) {
      return { ok: false, error: `${where}的正确答案下标必须是 0~${STAGE_OPTION_COUNT - 1}` };
    }
    rounds.push({ npc, options, answer });
  }
  return { ok: true, rounds };
}

/** 宽松解析：从数据库 JSON 字段还原可玩的剧本（坏数据返回空数组，不抛错）。 */
export function parseStageRounds(raw: unknown): StageRound[] {
  const result = validateStageRounds(raw);
  return result.ok ? result.rounds : [];
}

/** 从模型输出里抠 JSON（容忍 ```json 围栏与前后解释文字），解析失败返回 null。 */
export function extractJson(raw: string): unknown {
  let textValue = (raw ?? '').trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(textValue);
  if (fence) {
    textValue = fence[1].trim();
  }
  if (!textValue.startsWith('{') && !textValue.startsWith('[')) {
    const start = textValue.search(/[{[]/);
    const end = Math.max(textValue.lastIndexOf('}'), textValue.lastIndexOf(']'));
    if (start < 0 || end <= start) {
      return null;
    }
    textValue = textValue.slice(start, end + 1);
  }
  try {
    return JSON.parse(textValue);
  } catch {
    return null;
  }
}

/** 32 位确定性伪随机（同一种子恒返回同一序列）。 */
function mulberry32(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value = (value + 0x6d2b79f5) >>> 0;
    let t = value;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 某轮选项的展示顺序（原始下标数组）。
 *
 * 同一会话的同一轮恒返回相同顺序（刷新不乱跳），不同开局/不同轮次顺序不同——
 * 这样既避免了「正确项总在固定位置」，也不用把打乱顺序存库。
 *
 * @param sessionId 会话 id（开局不同 → 种子不同）
 * @param roundIndex 第几轮（0 起）
 * @param length 选项数（默认 5）
 */
export function shuffledOptionOrder(sessionId: number, roundIndex: number, length = STAGE_OPTION_COUNT): number[] {
  const order = Array.from({ length }, (_, index) => index);
  const random = mulberry32((Math.trunc(sessionId) * 2654435761 + (roundIndex + 1) * 40503) >>> 0);
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  return order;
}
