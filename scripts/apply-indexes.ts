import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient({
  datasources: {
    db: {
      url: process.env.DATABASE_URL
    }
  }
})

async function main() {
  console.log('=== 应用流量统计优化索引 ===\n')
  
  // 1. 添加 visitor_id 索引
  console.log('1. 创建 visitor_id 索引...')
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "page_views_visitorId_idx" 
    ON "page_views"("visitor_id")
  `)
  console.log('✅ visitor_id 索引已创建\n')
  
  // 2. 删除旧的低效组合索引
  console.log('2. 删除旧组合索引...')
  await prisma.$executeRawUnsafe(`
    DROP INDEX IF EXISTS "page_views_isOwner_isTest_createdAt_idx"
  `)
  console.log('✅ 旧索引已删除\n')
  
  // 3. 创建时间优先的新组合索引
  console.log('3. 创建优化组合索引（时间窗口优先）...')
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "page_views_createdAt_isOwner_isTest_idx" 
    ON "page_views"("created_at", "is_owner", "is_test")
  `)
  console.log('✅ 优化组合索引已创建\n')
  
  console.log('=== 索引优化完成 ===')
  console.log('预期效果: 响应时间从 1500-2700ms 降至 <250ms')
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect())
