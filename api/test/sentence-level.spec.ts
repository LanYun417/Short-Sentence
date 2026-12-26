/**
 * 题目难度阶梯的核心规则单测。
 *
 * 钉住：1 基础 4~8 词 / 2 进阶 9~14 词 / 3 高阶 15~24 词 的词数硬边界，
 * 缩写与连字符按 1 词计，以及难度按词数归一（防止标签与句长错位）。
 */
import { describe, expect, it } from 'vitest';
import {
  SENTENCE_DIFFICULTY_BANDS,
  SENTENCE_MAX_WORDS,
  SENTENCE_MIN_WORDS,
  countSentenceWords,
  difficultyByLength,
  difficultyForWords,
  fitsDifficultyBand,
  isOutOfSentenceLengthRange,
} from '../src/common/sentence/sentence-level.js';

describe('countSentenceWords', () => {
  it('按空白分词；缩写与连字符词算 1 个词，标点不计', () => {
    expect(countSentenceWords("I don't think it's a well-known place, right?")).toBe(8);
    expect(countSentenceWords('Hi.')).toBe(1);
    expect(countSentenceWords('')).toBe(0);
    expect(countSentenceWords('   ')).toBe(0);
  });
});

describe('难度词数阶梯（1 基础 4-8 / 2 进阶 9-14 / 3 高阶 15-24）', () => {
  it('三个阶梯的边界值正确', () => {
    expect(SENTENCE_DIFFICULTY_BANDS[1]).toEqual({ minWords: 4, maxWords: 8 });
    expect(SENTENCE_DIFFICULTY_BANDS[2]).toEqual({ minWords: 9, maxWords: 14 });
    expect(SENTENCE_DIFFICULTY_BANDS[3]).toEqual({ minWords: 15, maxWords: 24 });
    expect(SENTENCE_MIN_WORDS).toBe(4);
    expect(SENTENCE_MAX_WORDS).toBe(24);
  });

  it('difficultyForWords 按词数硬归一', () => {
    expect(difficultyForWords(1)).toBe(1);
    expect(difficultyForWords(4)).toBe(1);
    expect(difficultyForWords(8)).toBe(1);
    expect(difficultyForWords(9)).toBe(2);
    expect(difficultyForWords(14)).toBe(2);
    expect(difficultyForWords(15)).toBe(3);
    expect(difficultyForWords(24)).toBe(3);
    expect(difficultyForWords(30)).toBe(3);
  });

  it('difficultyByLength 直接用句子词数判难度', () => {
    expect(difficultyByLength('I want a hot coffee, please.')).toBe(1); // 6 词
    expect(difficultyByLength('I want a hot coffee because I am really tired today.')).toBe(2); // 11 词
    expect(
      difficultyByLength(
        'Although I was tired after work, I decided to cook dinner because my friends were coming over tonight.',
      ),
    ).toBe(3); // 18 词
  });

  it('fitsDifficultyBand：词数落在区间内才匹配', () => {
    const eight = 'one two three four five six seven eight';
    const nine = 'one two three four five six seven eight nine';
    const fifteen = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen';
    expect(fitsDifficultyBand(eight, 1)).toBe(true);
    expect(fitsDifficultyBand(nine, 1)).toBe(false);
    expect(fitsDifficultyBand(nine, 2)).toBe(true);
    expect(fitsDifficultyBand(fifteen, 2)).toBe(false);
    expect(fitsDifficultyBand(fifteen, 3)).toBe(true);
    expect(fitsDifficultyBand(eight, 99)).toBe(false);
  });

  it('isOutOfSentenceLengthRange：低于 4 词或高于 24 词算越界', () => {
    expect(isOutOfSentenceLengthRange('Hi there.')).toBe(true); // 2 词
    expect(isOutOfSentenceLengthRange('one two three four')).toBe(false);
    expect(isOutOfSentenceLengthRange(Array.from({ length: 24 }, () => 'word').join(' '))).toBe(false);
    expect(isOutOfSentenceLengthRange(Array.from({ length: 25 }, () => 'word').join(' '))).toBe(true);
  });
});
