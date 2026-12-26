-- AlterTable
ALTER TABLE `client_user` ADD COLUMN `points_balance` INTEGER NOT NULL DEFAULT 0 COMMENT '可消费积分余额（答题按规则获得，用于兑换漏签句签；与只增不减的 XP 完全独立）';

-- CreateTable
CREATE TABLE `client_point_log` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `event_key` VARCHAR(160) NOT NULL,
    `user_id` BIGINT NOT NULL,
    `event_type` VARCHAR(32) NOT NULL,
    `amount` INTEGER NOT NULL,
    `remark` VARCHAR(200) NOT NULL DEFAULT '',
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `client_point_log_event_key_key`(`event_key`),
    INDEX `client_point_log_user_id_created_at_idx`(`user_id`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
