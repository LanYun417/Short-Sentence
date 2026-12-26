/**
 * 运维脚本：为情景闯关批量生成固定选项剧本（6~12 轮，每轮 5 选 1）。
 *
 * 用法（先 npm run build）：
 *   node --env-file=.env dist/scripts/gen-stage-rounds.js          # 只补未生成的关卡
 *   node --env-file=.env dist/scripts/gen-stage-rounds.js --force  # 全部重新生成
 */
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module.js';
import { OkExpressAdapter } from '../src/common/http/ok-express.adapter.js';
import { StageService } from '../src/modules/client/stage/stage.service.js';

async function main(): Promise<void> {
  const force = process.argv.includes('--force');
  const app = await NestFactory.create(AppModule, new OkExpressAdapter());
  await app.init();
  const stages = app.get(StageService);
  const result = await stages.generateMissingStoryRounds(force);
  console.log(`生成完成：成功 ${result.generated.length}（${result.generated.join(', ')}）`);
  console.log(`跳过 ${result.skipped.length}（${result.skipped.join(', ')}）`);
  if (result.failed.length > 0) {
    console.log('失败：');
    for (const item of result.failed) {
      console.log(`  #${item.storyId}: ${item.error}`);
    }
  }
  await app.close();
  if (result.failed.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
