/**
 * 情景闯关接口。
 *
 * 说明：翻译开关走 `POST /:id/dialogue/translation`（后端为小程序留的 PATCH 别名）——
 * `wx.request` 不支持 PATCH；发消息时也会带 `showTranslation` 作为兜底。
 */
import { request } from '../utils/request';
import type {
  StageAnswerResult,
  StageClaimResult,
  StageDialogueView,
  StageOverview,
  StageSceneDetail,
  StageScriptDetail,
  StageTurnResult,
} from './types';

/** 闯关地图（场景汇总 + 推荐关卡 + 可领取数）。 */
export function fetchStageOverview(): Promise<StageOverview> {
  return request<StageOverview>('/client/stages');
}

/** 场景详情（该场景下的剧本列表）。 */
export function fetchStageScene(sceneId: number): Promise<StageSceneDetail> {
  return request<StageSceneDetail>(`/client/stages/scenes/${sceneId}`);
}

/** 剧本详情（该剧本下的关卡列表，含解锁/进度）。 */
export function fetchStageScript(scriptId: number): Promise<StageScriptDetail> {
  return request<StageScriptDetail>(`/client/stages/scripts/${scriptId}`);
}

/** 进入关卡：有会话就续聊，没有就新建（restart=true 重开一局）。 */
export function startDialogue(stageId: number, restart = false): Promise<StageDialogueView> {
  return request<StageDialogueView>(`/client/stages/${stageId}/dialogue`, {
    method: 'POST',
    data: { restart },
  });
}

/** 发一句 → 1~3 个角色回应 → 可能结束并给出复盘。 */
export function sendStageMessage(stageId: number, content: string, showTranslation: boolean): Promise<StageTurnResult> {
  return request<StageTurnResult>(`/client/stages/${stageId}/dialogue/messages`, {
    method: 'POST',
    data: { content, showTranslation },
  });
}

/** 选择一个回答提交判题（选错原地重选，累计 3 次失败需重新开始）。 */
export function answerStageOption(stageId: number, optionId: number): Promise<StageAnswerResult> {
  return request<StageAnswerResult>(`/client/stages/${stageId}/dialogue/answer`, {
    method: 'POST',
    data: { optionId },
  });
}

/** 主动结束对话。 */
export function endDialogue(stageId: number): Promise<StageDialogueView> {
  return request<StageDialogueView>(`/client/stages/${stageId}/dialogue/end`, { method: 'POST' });
}

/** 切换翻译显示开关并持久化（POST 别名：wx.request 不支持 PATCH）。 */
export function setStageTranslation(stageId: number, show: boolean): Promise<{ showTranslation: boolean }> {
  return request<{ showTranslation: boolean }>(`/client/stages/${stageId}/dialogue/translation`, {
    method: 'POST',
    data: { show },
  });
}

/** 领取通关奖励（幂等）。 */
export function claimStage(stageId: number): Promise<StageClaimResult> {
  return request<StageClaimResult>(`/client/stages/${stageId}/claim`, { method: 'POST' });
}
