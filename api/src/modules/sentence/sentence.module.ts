/**
 * 题库管理模块（管理端 + 生成流水线）。
 * 模块职责：管理端 CRUD（/api/sentences）与每日批量生成（SentenceGenService）。
 */
import { Module } from '@nestjs/common';
import { ConfigModule } from '../config/config.module.js';
import { SentenceController } from './sentence.controller.js';
import { SentenceService } from './sentence.service.js';
import { SentenceGenService } from './sentence-gen.service.js';
import { ReportController } from './report.controller.js';
import { ReportService } from './report.service.js';

@Module({
  imports: [ConfigModule],
  controllers: [SentenceController, ReportController],
  providers: [SentenceService, SentenceGenService, ReportService],
  // SentenceGenService 需要导出：client 模块的未来扩展（如用户端「等待更新」提示）可能查询批次状态
  // SentenceService 导出给 TaskModule 的「答题历史清理」任务使用（cleanupAnswerRecords）
  exports: [SentenceGenService, SentenceService],
})
export class SentenceModule {}
