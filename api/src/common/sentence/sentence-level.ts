/**
 * 题目难度阶梯（1 基础 / 2 进阶 / 3 高阶）。
 *
 * 设计原则：**难度 = 句长阶梯 + 语法复杂度同步递增**，而不是只靠语法标签。
 * - 1 基础：4~8 词，单一简单句，A1-A2 高频词，只允许一般现在 / 一般过去 / 情态动词；
 * - 2 进阶：9~14 词，恰好多一个复杂度台阶（一个从句/连接词，或进行/完成时，或被动，或普通短语动词）；
 * - 3 高阶：15~24 词，两个及以上复杂度标记（从句嵌套/复合时态/抽象名词/习语），仍是自然口语。
 *
 * 词数是硬边界：这里按词数做难度硬归一（4-8→1、9-14→2、15-24→3），
 * 语法层级由提示词与审核阶段把关；生成提示词、优化提示词、审核提示词共用同一套口径。
 * 连字符词与缩写（don't / well-known）都按 1 个词计。
 */

/** 难度等级：1 基础 / 2 进阶 / 3 高阶。 */
export type SentenceDifficulty = 1 | 2 | 3;

/** 各难度的词数区间（闭区间）。 */
export interface DifficultyWordBand {
  minWords: number;
  maxWords: number;
}

/** 三个难度的词数硬边界。 */
export const SENTENCE_DIFFICULTY_BANDS: Readonly<Record<SentenceDifficulty, DifficultyWordBand>> = {
  1: { minWords: 4, maxWords: 8 },
  2: { minWords: 9, maxWords: 14 },
  3: { minWords: 15, maxWords: 24 },
};

/** 全局允许的句长范围（低于下限太碎、高于上限不适合口语练习，入库前会丢弃）。 */
export const SENTENCE_MIN_WORDS = SENTENCE_DIFFICULTY_BANDS[1].minWords;
export const SENTENCE_MAX_WORDS = SENTENCE_DIFFICULTY_BANDS[3].maxWords;

/**
 * 统计英文句子的词数。
 * 只算字母/数字词元；缩写（don't、I'm）与连字符词（well-known）都算 1 个词。
 */
export function countSentenceWords(sentence: string): number {
  const tokens = sentence.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g);
  return tokens ? tokens.length : 0;
}

/** 词数 → 难度等级（<9→1、9~14→2、>=15→3）。 */
export function difficultyForWords(words: number): SentenceDifficulty {
  if (words >= SENTENCE_DIFFICULTY_BANDS[3].minWords) {
    return 3;
  }
  if (words >= SENTENCE_DIFFICULTY_BANDS[2].minWords) {
    return 2;
  }
  return 1;
}

/** 按句子词数硬归一难度（服务端权威，防止模型把长句标成基础或把短句标成高阶）。 */
export function difficultyByLength(sentence: string): SentenceDifficulty {
  return difficultyForWords(countSentenceWords(sentence));
}

/** 句子词数是否落在指定难度的闭区间内（审核 / 测试用）。 */
export function fitsDifficultyBand(sentence: string, difficulty: number): boolean {
  const band = SENTENCE_DIFFICULTY_BANDS[difficulty as SentenceDifficulty];
  if (!band) {
    return false;
  }
  const words = countSentenceWords(sentence);
  return words >= band.minWords && words <= band.maxWords;
}

/** 句长是否超出全局 4~24 词范围（入库前过滤极端长度）。 */
export function isOutOfSentenceLengthRange(sentence: string): boolean {
  const words = countSentenceWords(sentence);
  return words < SENTENCE_MIN_WORDS || words > SENTENCE_MAX_WORDS;
}
