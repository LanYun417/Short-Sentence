/**
 * 客户端积分控制器（/api/client/points）。
 * 权限口径：需登录（client 令牌）；数据按 userId 隔离。
 */
import { Controller, Get } from '@nestjs/common';
import { CurrentClientUser } from '../../../common/auth/auth.guard.js';
import type { ClientUserContext } from '../../../common/types.js';
import { PointsService, type PointsSummary } from '../../../common/points/points.service.js';

@Controller('client/points')
export class PointsController {
  constructor(private readonly points: PointsService) {}

  /** 积分概览（余额 / 今日已获 / 上限 / 下一张兑换价）。 */
  @Get()
  summary(@CurrentClientUser() user: ClientUserContext): Promise<PointsSummary> {
    return this.points.summary(user.userId);
  }
}
