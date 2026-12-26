-- AlterTable
ALTER TABLE `stage_story` ADD COLUMN `script_rounds` JSON NULL COMMENT '固定选项剧本（AI 预生成）：[{npc:[{speaker,contentEn,contentZh}],options:[{en,zh}]*5,answer:0..4}]；null=未生成';

-- AlterTable
ALTER TABLE `stage_dialogue_session` ADD COLUMN `wrong_count` INTEGER NOT NULL DEFAULT 0 COMMENT '本局累计答错次数（达到上限判闯关失败，需重新开始）';
