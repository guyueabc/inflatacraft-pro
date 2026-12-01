-- 优化流量统计模块索引

-- 1. 添加 visitor_id 单列索引，加速 COUNT DISTINCT 查询
CREATE INDEX IF NOT EXISTS "page_views_visitorId_idx" ON "page_views"("visitor_id");

-- 2. 调整组合索引顺序，时间窗口优先
DROP INDEX IF EXISTS "page_views_isOwner_isTest_createdAt_idx";
CREATE INDEX IF NOT EXISTS "page_views_createdAt_isOwner_isTest_idx" ON "page_views"("created_at", "is_owner", "is_test");
