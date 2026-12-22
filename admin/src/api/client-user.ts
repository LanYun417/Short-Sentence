/**
 * 客户端用户管理接口（「短句」运营后台）。
 */
import { del, get, post, put, request } from './request';
import type {
  AiQuotaUsage,
  BackfillSentenceCardsResult,
  ClientDeletionList,
  ClientUserDetail,
  ClientUserGrowth,
  ClientUserItem,
  ClientUserMissingSentenceCards,
  ClientUserQuery,
  ClientUserSentenceCard,
  GrantSentenceCardResult,
  PageQuery,
  PageResult,
} from '@/types/api';

/** 分页查询客户端用户 */
export function getClientUserListApi(params: ClientUserQuery): Promise<PageResult<ClientUserItem>> {
  return get<PageResult<ClientUserItem>>('/client-users', params);
}

/** 用户详情（含学习数据与最近答题） */
export function getClientUserDetailApi(id: number): Promise<ClientUserDetail> {
  return get<ClientUserDetail>(`/client-users/${id}`);
}

/** 用户今日 AI 额度用量（排查「把 AI 刷爆了」的用户） */
export function getClientUserAiQuotaApi(id: number): Promise<AiQuotaUsage> {
  return get<AiQuotaUsage>(`/client-users/${id}/ai-quota`);
}

/** 设置单用户专属每日 AI 额度（null = 清除专属、跟随全局；0 = 禁用） */
export function setClientUserAiQuotaApi(id: number, dailyQuota: number | null): Promise<null> {
  return put<null>(`/client-users/${id}/ai-quota`, { dailyQuota });
}

/**
 * 导出客户端用户 CSV（流式；筛选与列表共用同一套条件）。
 *
 * 参数不含分页字段：导出是「全量按筛选」，传 page/pageSize 只会让调用方困惑
 * （日志的三个导出函数同样用 `Omit` 抠掉分页，保持一致）。
 */
export function exportClientUsersApi(params: Omit<ClientUserQuery, 'page' | 'pageSize'>): Promise<Blob> {
  return request<Blob>({
    url: '/client-users/export',
    method: 'GET',
    params,
    responseType: 'blob',
  });
}

/** 成长概览（XP / 等级 / 成就 / 场景地图） */
export function getClientUserGrowthApi(id: number): Promise<ClientUserGrowth> {
  return get<ClientUserGrowth>(`/client-users/${id}/growth`);
}

/** 已获得的句签列表 */
export function getClientUserSentenceCardsApi(id: number): Promise<ClientUserSentenceCard[]> {
  return get<ClientUserSentenceCard[]>(`/client-users/${id}/sentence-cards`);
}

/** 补发过往漏领的句签（幂等） */
export function backfillClientUserSentenceCardsApi(id: number): Promise<BackfillSentenceCardsResult> {
  return post<BackfillSentenceCardsResult>(`/client-users/${id}/sentence-cards/backfill`);
}

/** 未拥有的句签（total + 最近一批，按业务日期倒序） */
export function getClientUserMissingSentenceCardsApi(id: number): Promise<ClientUserMissingSentenceCards> {
  return get<ClientUserMissingSentenceCards>(`/client-users/${id}/sentence-cards/missing`);
}

/** 一键解锁指定句签（幂等；重复解锁返回 alreadyOwned=true） */
export function grantClientUserSentenceCardApi(id: number, cardId: number): Promise<GrantSentenceCardResult> {
  return post<GrantSentenceCardResult>(`/client-users/${id}/sentence-cards/grant`, { cardId });
}

/** 启用 / 禁用 */
export function setClientUserStatusApi(id: number, status: number): Promise<null> {
  return put<null>(`/client-users/${id}/status`, { status });
}

/** 重置密码（同时强制下线） */
export function resetClientUserPasswordApi(id: number, newPassword: string): Promise<null> {
  return put<null>(`/client-users/${id}/password`, { newPassword });
}

/** 强制下线（不改密码，仅令旧令牌失效） */
export function forceClientUserOfflineApi(id: number): Promise<null> {
  return post<null>(`/client-users/${id}/offline`);
}

/** 删除用户（级联清理学习数据，日志类表保留） */
export function deleteClientUserApi(id: number): Promise<null> {
  return del<null>(`/client-users/${id}`);
}

/** 账号注销记录（分页 + 原因分布；表里无用户标识，只能按时间/原因看趋势） */
export function getClientDeletionsApi(params: PageQuery): Promise<ClientDeletionList> {
  return get<ClientDeletionList>('/client-users/deletions', params);
}
