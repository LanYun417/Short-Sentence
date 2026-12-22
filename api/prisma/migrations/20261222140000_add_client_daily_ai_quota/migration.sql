-- 客户端用户专属每日 AI 额度：NULL = 跟随全局配置（ai.dailyQuota），0 = 禁用该用户的 AI 调用
ALTER TABLE `client_user`
  ADD COLUMN `daily_ai_quota` INT NULL DEFAULT NULL COMMENT '专属每日 AI 额度（null = 跟随全局配置；0 表示禁用该用户的 AI 调用）';
