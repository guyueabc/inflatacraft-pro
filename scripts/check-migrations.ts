import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient({
  datasources: {
    db: {
      url: process.env.DATABASE_URL
    }
  }
})

async function main() {
  const migrations = await prisma.$queryRaw<Array<{
    migration_name: string
    finished_at: Date | null
  }>>`
    SELECT migration_name, finished_at 
    FROM _prisma_migrations 
    ORDER BY finished_at DESC 
    LIMIT 10
  `
  
  console.log('=== 迁移历史 ===')
  migrations.forEach(m => {
    console.log(`${m.migration_name} - ${m.finished_at}`)
  })
  
  const hasOptimization = migrations.some(m => 
    m.migration_name.includes('20261201172243_optimize_analytics_indexes')
  )
  
  console.log('\n索引优化迁移状态:', hasOptimization ? '✅ 已应用' : '❌ 未应用')
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect())
