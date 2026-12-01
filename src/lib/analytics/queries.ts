import { prisma } from "@/lib/prisma";

/**
 * 核心流量查询 — 单次扫表返回所有聚合维度
 * 
 * 优化前：aggregate() + daily() + hourly() = 3 次独立查询
 * 优化后：单个 CTE 查询返回 summary + daily，减少扫表次数
 */

type SummaryRow = {
  total_pv: bigint;
  total_uv: bigint;
  ads_pv: bigint;
  ads_uv: bigint;
  organic_pv: bigint;
  organic_uv: bigint;
  direct_pv: bigint;
  social_pv: bigint;
  referral_pv: bigint;
};

type DailyRow = SummaryRow & { date: Date };

type HourlyRow = { hour: number; pv: bigint };

export type AggregateResult = {
  totalPV: number;
  totalUV: number;
  adsPV: number;
  adsUV: number;
  organicPV: number;
  organicUV: number;
  directPV: number;
  socialPV: number;
  referralPV: number;
};

export type DailyResult = {
  date: string;
  pv: number;
  uv: number;
  adsPV: number;
  organicPV: number;
  directPV: number;
  socialPV: number;
  referralPV: number;
};

const FILTER = "is_owner = FALSE AND is_test = FALSE AND country IS DISTINCT FROM 'CN'";

function toAggregate(row: SummaryRow): AggregateResult {
  return {
    totalPV: Number(row.total_pv),
    totalUV: Number(row.total_uv),
    adsPV: Number(row.ads_pv),
    adsUV: Number(row.ads_uv),
    organicPV: Number(row.organic_pv),
    organicUV: Number(row.organic_uv),
    directPV: Number(row.direct_pv),
    socialPV: Number(row.social_pv),
    referralPV: Number(row.referral_pv),
  };
}

function toDaily(row: DailyRow): DailyResult {
  return {
    date: row.date.toISOString().slice(0, 10),
    pv: Number(row.total_pv),
    uv: Number(row.total_uv),
    adsPV: Number(row.ads_pv),
    organicPV: Number(row.organic_pv),
    directPV: Number(row.direct_pv),
    socialPV: Number(row.social_pv),
    referralPV: Number(row.referral_pv),
  };
}

/**
 * 合并查询：一次性返回 current + previous + hourly 所有数据
 * 
 * 优化收益：
 * - 减少数据库往返次数（3次 → 1次）
 * - 共享 CTE 预过滤，避免重复扫表
 * - 减少连接建立开销
 */
export async function queryTrafficUnified(params: {
  currentStart: Date;
  currentEnd: Date;
  previousStart?: Date;
  previousEnd?: Date;
  includeDaily?: boolean;
  includeHourly?: boolean;
}): Promise<{
  current: { summary: AggregateResult; daily: DailyResult[] };
  previous: { summary: AggregateResult; daily: DailyResult[] } | null;
  hourly: Array<{ hour: number; pv: number }> | null;
}> {
  const { currentStart, currentEnd, previousStart, previousEnd, includeDaily = true, includeHourly = false } = params;
  
  const hasPrevious = previousStart && previousEnd;
  
  // 构建 CTE 片段
  const ctes: string[] = [];
  const selects: string[] = [];

  // CTE 1: current_filtered
  ctes.push(`
    current_filtered AS (
      SELECT 
        created_at, 
        visitor_id, 
        traffic_type,
        date_trunc('day', created_at) AS day_bucket,
        EXTRACT(HOUR FROM created_at)::int AS hour_bucket
      FROM page_views
      WHERE created_at >= $1 AND created_at < $2 AND ${FILTER}
    )
  `);

  // CTE 2: previous_filtered (条件)
  if (hasPrevious) {
    ctes.push(`
      previous_filtered AS (
        SELECT 
          created_at, 
          visitor_id, 
          traffic_type,
          date_trunc('day', created_at) AS day_bucket
        FROM page_views
        WHERE created_at >= $3 AND created_at < $4 AND ${FILTER}
      )
    `);
  }

  // CTE 3: current_summary
  ctes.push(`
    current_summary AS (
      SELECT
        'current_summary'::text AS type,
        NULL::timestamp AS date,
        NULL::int AS hour,
        COUNT(*)::bigint AS total_pv,
        COUNT(DISTINCT visitor_id)::bigint AS total_uv,
        COUNT(*) FILTER (WHERE traffic_type='ads')::bigint AS ads_pv,
        COUNT(DISTINCT visitor_id) FILTER (WHERE traffic_type='ads')::bigint AS ads_uv,
        COUNT(*) FILTER (WHERE traffic_type='organic')::bigint AS organic_pv,
        COUNT(DISTINCT visitor_id) FILTER (WHERE traffic_type='organic')::bigint AS organic_uv,
        COUNT(*) FILTER (WHERE traffic_type='direct')::bigint AS direct_pv,
        COUNT(*) FILTER (WHERE traffic_type='social')::bigint AS social_pv,
        COUNT(*) FILTER (WHERE traffic_type='referral')::bigint AS referral_pv
      FROM current_filtered
    )
  `);

  // CTE 4: previous_summary (条件)
  if (hasPrevious) {
    ctes.push(`
      previous_summary AS (
        SELECT
          'previous_summary'::text AS type,
          NULL::timestamp AS date,
          NULL::int AS hour,
          COUNT(*)::bigint AS total_pv,
          COUNT(DISTINCT visitor_id)::bigint AS total_uv,
          COUNT(*) FILTER (WHERE traffic_type='ads')::bigint AS ads_pv,
          COUNT(DISTINCT visitor_id) FILTER (WHERE traffic_type='ads')::bigint AS ads_uv,
          COUNT(*) FILTER (WHERE traffic_type='organic')::bigint AS organic_pv,
          COUNT(DISTINCT visitor_id) FILTER (WHERE traffic_type='organic')::bigint AS organic_uv,
          COUNT(*) FILTER (WHERE traffic_type='direct')::bigint AS direct_pv,
          COUNT(*) FILTER (WHERE traffic_type='social')::bigint AS social_pv,
          COUNT(*) FILTER (WHERE traffic_type='referral')::bigint AS referral_pv
        FROM previous_filtered
      )
    `);
  }

  // SELECT 1: current_summary
  selects.push('SELECT * FROM current_summary');

  // SELECT 2: previous_summary (条件)
  if (hasPrevious) {
    selects.push('SELECT * FROM previous_summary');
  }

  // SELECT 3: current_daily (条件)
  if (includeDaily) {
    selects.push(`
      SELECT 
        'current_daily'::text AS type,
        day_bucket AS date,
        NULL::int AS hour,
        COUNT(*)::bigint AS total_pv,
        COUNT(DISTINCT visitor_id)::bigint AS total_uv,
        COUNT(*) FILTER (WHERE traffic_type='ads')::bigint AS ads_pv,
        COUNT(DISTINCT visitor_id) FILTER (WHERE traffic_type='ads')::bigint AS ads_uv,
        COUNT(*) FILTER (WHERE traffic_type='organic')::bigint AS organic_pv,
        COUNT(DISTINCT visitor_id) FILTER (WHERE traffic_type='organic')::bigint AS organic_uv,
        COUNT(*) FILTER (WHERE traffic_type='direct')::bigint AS direct_pv,
        COUNT(*) FILTER (WHERE traffic_type='social')::bigint AS social_pv,
        COUNT(*) FILTER (WHERE traffic_type='referral')::bigint AS referral_pv
      FROM current_filtered
      GROUP BY day_bucket
    `);
  }

  // SELECT 4: hourly (条件)
  if (includeHourly) {
    selects.push(`
      SELECT 
        'hourly'::text AS type,
        NULL::timestamp AS date,
        hour_bucket AS hour,
        COUNT(*)::bigint AS total_pv,
        0::bigint AS total_uv,
        0::bigint AS ads_pv,
        0::bigint AS ads_uv,
        0::bigint AS organic_pv,
        0::bigint AS organic_uv,
        0::bigint AS direct_pv,
        0::bigint AS social_pv,
        0::bigint AS referral_pv
      FROM current_filtered
      GROUP BY hour_bucket
    `);
  }

  // 组装完整 SQL
  const sql = `
    WITH ${ctes.join(',\n')}
    ${selects.join('\n    UNION ALL\n    ')}
  `;

  // 调试：打印生成的 SQL（阶段3优化验证）
  if (process.env.NODE_ENV !== 'production') {
    console.log('[queryTrafficUnified] Generated SQL:', sql.slice(0, 500));
  }

  type ResultRow = {
    type: string;
    date: Date | null;
    hour: number | null;
  } & SummaryRow;

  const params_array = hasPrevious 
    ? [currentStart, currentEnd, previousStart, previousEnd]
    : [currentStart, currentEnd];

  const rows = await prisma.$queryRawUnsafe<ResultRow[]>(sql, ...params_array);

  const currentSummaryRow = rows.find((r) => r.type === "current_summary");
  const previousSummaryRow = rows.find((r) => r.type === "previous_summary");
  const currentDailyRows = rows.filter((r) => r.type === "current_daily");
  const hourlyRows = rows.filter((r) => r.type === "hourly");

  const emptyAggregate: AggregateResult = {
    totalPV: 0,
    totalUV: 0,
    adsPV: 0,
    adsUV: 0,
    organicPV: 0,
    organicUV: 0,
    directPV: 0,
    socialPV: 0,
    referralPV: 0,
  };

  return {
    current: {
      summary: currentSummaryRow ? toAggregate(currentSummaryRow) : emptyAggregate,
      daily: currentDailyRows.map((r) => toDaily(r as DailyRow)),
    },
    previous: hasPrevious && previousSummaryRow
      ? {
          summary: toAggregate(previousSummaryRow),
          daily: [],
        }
      : null,
    hourly: hourlyRows.length > 0
      ? hourlyRows.map((r) => ({ hour: r.hour!, pv: Number(r.total_pv) }))
      : null,
  };
}

/**
 * 单次查询返回时间窗口的 summary + daily 数据（向后兼容，内部使用 queryTrafficUnified）
 */
export async function queryTrafficWindow(
  start: Date,
  end: Date,
  includeDaily = true
): Promise<{ summary: AggregateResult; daily: DailyResult[] }> {
  const result = await queryTrafficUnified({
    currentStart: start,
    currentEnd: end,
    includeDaily,
  });
  return result.current;
}

/**
 * 单独查询 hourly 数据（向后兼容，建议使用 queryTrafficUnified）
 */
export async function queryHourly(start: Date, end: Date): Promise<Array<{ hour: number; pv: number }>> {
  const result = await queryTrafficUnified({
    currentStart: start,
    currentEnd: end,
    includeDaily: false,
    includeHourly: true,
  });
  return result.hourly || [];
}
