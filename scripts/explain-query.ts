import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient({
  datasources: {
    db: {
      url: process.env.DATABASE_URL
    }
  }
})

async function main() {
  console.log('=== 查询计划分析 ===\n')
  
  // 获取当前月份的时间范围
  const now = new Date()
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1)
  const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1)
  
  console.log(`时间范围: ${startOfMonth.toISOString()} 至 ${endOfMonth.toISOString()}\n`)
  
  // EXPLAIN ANALYZE 实际查询
  const plan = await prisma.$queryRawUnsafe<any[]>(`
    EXPLAIN ANALYZE
    WITH filtered AS (
      SELECT 
        created_at, 
        visitor_id, 
        traffic_type,
        date_trunc('day', created_at) AS day_bucket
      FROM page_views
      WHERE created_at >= $1 AND created_at < $2 
        AND is_owner = false AND is_test = false
    )
    SELECT
      COUNT(*)::bigint AS total_pv,
      COUNT(DISTINCT visitor_id)::bigint AS total_uv
    FROM filtered
  `, startOfMonth, endOfMonth)
  
  console.log('查询计划:')
  plan.forEach(line => console.log(line['QUERY PLAN']))
  
  console.log('\n关键指标:')
  const executionTime = plan.find(l => l['QUERY PLAN']?.includes('Execution Time'))
  const indexScans = plan.filter(l => l['QUERY PLAN']?.includes('Index'))
  
  if (executionTime) {
    const time = executionTime['QUERY PLAN'].match(/(\d+\.\d+) ms/)?.[1]
    console.log(`  执行时间: ${time}ms`)
  }
  
  if (indexScans.length > 0) {
    console.log(`  索引扫描: ${indexScans.length} 次`)
    indexScans.forEach(scan => console.log(`    - ${scan['QUERY PLAN'].trim()}`))
  } else {
    console.log('  ⚠️  未使用索引扫描，可能使用 Seq Scan（全表扫描）')
  }
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect())
