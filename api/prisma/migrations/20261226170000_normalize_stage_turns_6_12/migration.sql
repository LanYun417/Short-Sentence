-- 数据修复：情景闯关固定为 6~12 轮（旧版自由对话遗留的 8~14 等越界配置统一收口）
UPDATE `stage_story`
SET `min_turns` = 6, `max_turns` = 12
WHERE `min_turns` < 6 OR `min_turns` > 12 OR `max_turns` > 12 OR `max_turns` < `min_turns`;
