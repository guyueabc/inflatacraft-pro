import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient({
  datasources: {
    db: {
      url: process.env.DATABASE_URL
    }
  }
})

async function main() {
  const indexes = await prisma.$queryRaw<Array<{
    indexname: string
    indexdef: string
  }>>`
    SELECT indexname, indexdef 
    FROM pg_indexes 
    WHERE tablename = 'page_views' 
    AND schemaname = 'public'
    ORDER BY indexname
  `
  
  console.log('=== page_views 表索引列表 ===\n')
  indexes.forEach(idx => {
    console.log(`${idx.indexname}:`)
    console.log(`  ${idx.indexdef}\n`)
  })
  
  const hasVisitorIdIndex = indexes.some(i => i.indexname.includes('visitorId'))
  const hasCreatedAtFirst = indexes.some(i => 
    i.indexname.includes('createdAt') && 
    i.indexdef.includes('created_at') &&
    i.indexdef.indexOf('created_at') < i.indexdef.indexOf('is_owner')
  )
  
  console.log('优化索引状态:')
  console.log(`  visitor_id 索引: ${hasVisitorIdIndex ? '✅ 存在' : '❌ 缺失'}`)
  console.log(`  created_at 优先组合索引: ${hasCreatedAtFirst ? '✅ 存在' : '❌ 缺失'}`)
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect())
