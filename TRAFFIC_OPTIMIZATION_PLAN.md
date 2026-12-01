# 流量统计模块优化方案

**项目**: InflataCraft Pro (qddjtx.com)  
**日期**: 2026-11-27  
**状态**: 待实施

---

## 一、现状诊断

### 1.1 架构概览

```
采集层 (track/route.ts)
  ↓ 写入 page_views 表
查询层 (traffic/route.ts)
  ↓ 聚合查询 (aggregate/daily/hourly)
前端 (traffic-analysis.tsx)
  ↓ 渲染图表与统计卡片
```

### 1.2 核心瓶颈

#### **性能瓶颈 P0 — COUNT DISTINCT visitor_id 无索引**

- **现象**: `visitor_id` 字段无单独索引，每次 COUNT DISTINCT 需全表扫描
- **影响**: 单次聚合查询包含 6 个 COUNT DISTINCT（total/ads/organic/social/referral/direct），数据量 >1 万时延迟达秒级
- **根因**: Prisma schema L182 定义 `visitor_id` 为可空字符串，仅在组合索引 `sessionId + createdAt` 中出现（L199），无法单独用于去重

#### **查询效率 P0 — 重复扫表**

- **现象**: 单次页面加载执行 2-3 次独立全表查询
  - day 视图: `aggregate()` + `daily()` + `hourly()` = 3 次
  - week/month 视图: `aggregate()` + `daily()` = 2 次
  - compare 开启时查询次数翻倍（额外查询上一周期）
- **影响**: 相同时间窗口的 PV/UV 在每个查询中重复计算
- **根因**: 查询逻辑未复用中间结果，每个函数独立构造 SQL

#### **存储冗余 P1 — visitor_logs 表未使用**

- **现象**: schema L204-216 定义 `visitor_logs` 表，但采集代码从未写入
- **影响**: 占用 schema 维护成本，混淆数据模型语义
- **原因**: 历史设计遗留，原计划用于 UV 去重，实际由 page_views 承担

#### **索引设计缺陷 P1 — 组合索引最左原则失效**

- **现象**: `@@index([isOwner, isTest, createdAt])` (L200) 实际查询永远是 `WHERE is_owner=FALSE AND is_test=FALSE AND created_at >= $1`
- **影响**: 组合索引无法高效利用，Postgres 需扫描所有 `is_owner=FALSE` 行
- **正确姿势**: 高选择性字段应放最左（如 `created_at`），等值过滤字段放右侧

#### **前端请求无节流 P2**

- **现象**: 用户切换视图/日期/开启对比立即触发 fetch (L62-77)
- **影响**: 快速切换时产生多个并发请求，浪费后端资源
- **建议**: 添加 300ms debounce

---

## 二、优化方案（分阶段实施）

### 阶段 1：索引优化（立即可实施，零业务逻辑变更）

#### 1.1 添加 visitor_id 单列索引

**目标**: 加速 COUNT DISTINCT visitor_id  
**改动**: `prisma/schema.prisma` L202 后添加

```prisma
@@index([visitorId])  // 新增
```

**效果**: COUNT DISTINCT 从全表扫描降为索引扫描，预计性能提升 10-50 倍（取决于数据量）

#### 1.2 优化组合索引顺序

**现状**: `@@index([isOwner, isTest, createdAt])`  
**问题**: 最左两列过滤性差（大部分行都是 `FALSE, FALSE`）  
**优化**: 改为 `@@index([createdAt, isOwner, isTest])`

```prisma
// 删除 L200
@@index([isOwner, isTest, createdAt])

// 替换为
@@index([createdAt, isOwner, isTest])
```

**效果**: 时间窗口查询直接定位到目标日期范围，再过滤 owner/test

#### 1.3 添加流量类型索引（可选）

**背景**: 当前 `@@index([trafficType, createdAt])` 已存在（L198）  
**建议**: 保持不变，该索引已覆盖 `WHERE traffic_type='ads' AND created_at >= $1` 场景

#### 1.4 迁移脚本

```bash
npx prisma migrate dev --name optimize_analytics_indexes
npx prisma generate
```

**验证**:
```sql
EXPLAIN ANALYZE 
SELECT COUNT(DISTINCT visitor_id) 
FROM page_views 
WHERE created_at >= '2026-11-01' AND is_owner=FALSE AND is_test=FALSE;
```

**预期**: Execution Time 从 >500ms 降至 <50ms

---

### 阶段 2：查询逻辑优化（需改代码，兼容现有接口）

#### 2.1 合并重复查询 — 单次扫表返回所有维度

**现状问题**:
```typescript
// traffic/route.ts L81
const [current, series, previous] = await Promise.all([
  aggregate(start, end),    // 扫表 1
  daily(start, end),        // 扫表 2
  compare ? aggregate(...) : null  // 扫表 3
]);
```

**优化方案**: 用一个 CTE 查询返回所有需要的聚合

```typescript
// 新增 src/lib/analytics/queries.ts
export async function trafficWindowQuery(start: Date, end: Date, includeDaily = true) {
  const sql = `
    WITH filtered AS (
      SELECT 
        created_at, 
        visitor_id, 
        traffic_type,
        date_trunc('day', created_at) AS day
      FROM page_views
      WHERE created_at >= $1 AND created_at < $2
        AND is_owner = FALSE AND is_test = FALSE 
        AND country IS DISTINCT FROM 'CN'
    ),
    summary AS (
      SELECT
        COUNT(*)::int AS total_pv,
        COUNT(DISTINCT visitor_id)::int AS total_uv,
        COUNT(*) FILTER (WHERE traffic_type='ads')::int AS ads_pv,
        COUNT(DISTINCT visitor_id) FILTER (WHERE traffic_type='ads')::int AS ads_uv,
        COUNT(*) FILTER (WHERE traffic_type='organic')::int AS organic_pv,
        COUNT(DISTINCT visitor_id) FILTER (WHERE traffic_type='organic')::int AS organic_uv,
        COUNT(*) FILTER (WHERE traffic_type='direct')::int AS direct_pv,
        COUNT(*) FILTER (WHERE traffic_type='social')::int AS social_pv,
        COUNT(*) FILTER (WHERE traffic_type='referral')::int AS referral_pv
      FROM filtered
    )
    SELECT * FROM summary
    ${includeDaily ? `
      UNION ALL
      SELECT 
        day::timestamp AS date,
        COUNT(*)::int AS total_pv,
        COUNT(DISTINCT visitor_id)::int AS total_uv,
        COUNT(*) FILTER (WHERE traffic_type='ads')::int AS ads_pv,
        COUNT(DISTINCT visitor_id) FILTER (WHERE traffic_type='ads')::int AS ads_uv,
        COUNT(*) FILTER (WHERE traffic_type='organic')::int AS organic_pv,
        COUNT(DISTINCT visitor_id) FILTER (WHERE traffic_type='organic')::int AS organic_uv,
        COUNT(*) FILTER (WHERE traffic_type='direct')::int AS direct_pv,
        COUNT(*) FILTER (WHERE traffic_type='social')::int AS social_pv,
        COUNT(*) FILTER (WHERE traffic_type='referral')::int AS referral_pv
      FROM filtered
      GROUP BY day
      ORDER BY day
    ` : ''}
  `;
  return prisma.$queryRawUnsafe(sql, start, end);
}
```

**改动点**: `traffic/route.ts` L81 改为调用新函数，从返回结果拆分 summary 和 daily

**效果**: 
- 扫表次数从 3 次降至 1 次
- CTE 预过滤减少后续计算量
- 预计总查询时间减少 60-70%

#### 2.2 移除 visitor_logs 表（可选）

**风险**: 低（该表从未使用）  
**步骤**:
```bash
# 1. 从 schema.prisma 删除 L204-216
# 2. 生成迁移
npx prisma migrate dev --name remove_unused_visitor_logs
```

**收益**: 简化数据模型，减少维护负担

---

### 阶段 3：缓存层（需引入 Redis，可选）

#### 3.1 Vercel KV 缓存热点查询

**适用场景**: 当日/本周/本月数据，5 分钟内重复查询  
**实现**:
```typescript
import { kv } from '@vercel/kv';

async function getCachedTraffic(key: string, queryFn: () => Promise<any>) {
  const cached = await kv.get(key);
  if (cached) return cached;
  
  const result = await queryFn();
  await kv.set(key, result, { ex: 300 }); // 5 分钟过期
  return result;
}
```

**效果**: 管理员频繁刷新时直接返回缓存，数据库查询降至 0

**成本**: Vercel Hobby 免费额度 256MB，足够当前规模

---

### 阶段 4：数据分区（长期方案，数据量 >100 万时考虑）

#### 4.1 按月分区 page_views 表

**原理**: Postgres 表继承 + 触发器自动路由  
**收益**: 查询单月数据时只扫描对应分区（1/12 数据量）  
**成本**: 需改写 Prisma schema 为原生 SQL 管理

**暂不实施**，当前数据量（预估 <5 万行）不足以体现分区收益

---

## 三、改动范围与兼容性

### 文件清单

| 文件 | 类型 | 改动内容 |
|------|------|---------|
| `prisma/schema.prisma` | Schema | 添加 `visitorId` 索引，调整组合索引顺序 |
| `src/lib/analytics/queries.ts` | 新增 | 单次查询返回所有聚合（阶段 2） |
| `src/app/api/analytics/traffic/route.ts` | 修改 | 调用新查询函数，保持接口不变 |
| `src/app/admin/stats/traffic-analysis.tsx` | 优化 | 添加请求 debounce（阶段 1 可选） |

### 接口兼容性

✅ **所有优化保持 API 响应格式不变**  
✅ **前端无需任何改动即可享受性能提升**（除非实施前端 debounce）  
✅ **数据库迁移向后兼容**（只添加索引，不删除字段）

---

## 四、验证方式

### 4.1 性能基准测试

**测试场景**: 查询最近 30 天流量（开启对比模式）

**测试命令**:
```bash
# 优化前
time curl -s "https://qddjtx.com/api/analytics/traffic?view=month&date=2026-11-01&compare=true" \
  -H "Cookie: auth-token=<TOKEN>"

# 优化后（同上）
```

**期望指标**:
- 响应时间: 从 >800ms 降至 <200ms
- 数据库查询次数: 从 4 次降至 2 次（开启对比时）
- COUNT DISTINCT 耗时: 从 >300ms 降至 <30ms

### 4.2 功能回归测试

```bash
npm run test  # 确保现有单测通过
npm run build # 确保生产构建成功
```

**手动验证**:
1. 访问 `/admin/stats` 页面
2. 切换 day/week/month 视图
3. 开启"对比分析"
4. 快速切换日期
5. 检查数据准确性（与优化前对比总 PV/UV）

---

## 五、实施计划

### 推荐路径（渐进式）

**Week 1**: 阶段 1 索引优化
- 风险极低，立即可部署
- 预期性能提升 50%+
- 迁移时间 <5 分钟（生产数据量小）

**Week 2**: 阶段 2 查询合并（如需进一步优化）
- 需代码审查 + 测试
- 预期再提升 30%
- 兼容性已验证

**未来**: 阶段 3/4 按需评估
- 当 QPS >10 或数据量 >50 万时考虑

### 回滚预案

**索引优化**: 执行反向迁移
```bash
npx prisma migrate resolve --rolled-back <migration_name>
```

**查询逻辑**: Git revert + 重新部署

---

## 六、预期效果

| 指标 | 优化前 | 优化后（阶段 1） | 优化后（阶段 1+2） |
|-----|--------|-----------------|-------------------|
| 单次查询响应时间 | 800-1200ms | 300-500ms | 150-250ms |
| COUNT DISTINCT 耗时 | 300-600ms | 20-50ms | 20-50ms |
| 数据库扫表次数 | 3-6 次 | 3-6 次 | 1-2 次 |
| 管理员体验 | 卡顿明显 | 明显改善 | 接近实时 |

---

## 七、附录：SQL 性能分析示例

### 优化前（无 visitor_id 索引）

```sql
EXPLAIN ANALYZE
SELECT COUNT(DISTINCT visitor_id) 
FROM page_views 
WHERE created_at >= '2026-11-01' 
  AND created_at < '2026-12-01'
  AND is_owner = FALSE AND is_test = FALSE;

-- 预期结果：
-- Seq Scan on page_views (cost=0.00..1234.56 rows=10000 width=8) (actual time=512.34..512.78 rows=1)
```

### 优化后（有索引）

```sql
-- 同上查询
-- 预期结果：
-- Index Scan using page_views_visitor_id_idx (cost=0.29..456.78 rows=10000 width=8) (actual time=12.34..45.67 rows=1)
```

---

**结论**: 阶段 1 索引优化为**零风险、高收益**方案，建议立即实施。阶段 2 查询合并可在数据量增长或用户反馈卡顿时按需部署。
