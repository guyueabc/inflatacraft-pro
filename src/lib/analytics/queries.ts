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
 * 单次查询返回时间窗口的 summary + daily 数据
 */
export async function queryTrafficWindow(
  start: Date,
  end: Date,
  includeDaily = true
): Promise<{ summary: AggregateResult; daily: DailyResult[] }> {
  const sql = `
    WITH filtered AS (
      SELECT 
        created_at, 
        visitor_id, 
        traffic_type
      FROM page_views
      WHERE created_at >= $1 AND created_at < $2 AND ${FILTER}
    ),
    summary AS (
      SELECT
        'summary'::text AS type,
        NULL::timestamp AS date,
        COUNT(*)::bigint AS total_pv,
        COUNT(DISTINCT visitor_id)::bigint AS total_uv,
        COUNT(*) FILTER (WHERE traffic_type='ads')::bigint AS ads_pv,
        COUNT(DISTINCT visitor_id) FILTER (WHERE traffic_type='ads')::bigint AS ads_uv,
        COUNT(*) FILTER (WHERE traffic_type='organic')::bigint AS organic_pv,
        COUNT(DISTINCT visitor_id) FILTER (WHERE traffic_type='organic')::bigint AS organic_uv,
        COUNT(*) FILTER (WHERE traffic_type='direct')::bigint AS direct_pv,
        COUNT(*) FILTER (WHERE traffic_type='social')::bigint AS social_pv,
        COUNT(*) FILTER (WHERE traffic_type='referral')::bigint AS referral_pv
      FROM filtered
    )
    SELECT * FROM summary
    ${
      includeDaily
        ? `
      UNION ALL
      SELECT 
        'daily'::text AS type,
        date_trunc('day', created_at) AS date,
        COUNT(*)::bigint AS total_pv,
        COUNT(DISTINCT visitor_id)::bigint AS total_uv,
        COUNT(*) FILTER (WHERE traffic_type='ads')::bigint AS ads_pv,
        COUNT(DISTINCT visitor_id) FILTER (WHERE traffic_type='ads')::bigint AS ads_uv,
        COUNT(*) FILTER (WHERE traffic_type='organic')::bigint AS organic_pv,
        COUNT(DISTINCT visitor_id) FILTER (WHERE traffic_type='organic')::bigint AS organic_uv,
        COUNT(*) FILTER (WHERE traffic_type='direct')::bigint AS direct_pv,
        COUNT(*) FILTER (WHERE traffic_type='social')::bigint AS social_pv,
        COUNT(*) FILTER (WHERE traffic_type='referral')::bigint AS referral_pv
      FROM filtered
      GROUP BY date_trunc('day', created_at)
      ORDER BY date_trunc('day', created_at)
    `
        : ""
    }
  `;

  type ResultRow = {
    type: string;
    date: Date | null;
  } & SummaryRow;

  const rows = await prisma.$queryRawUnsafe<ResultRow[]>(sql, start, end);

  const summaryRow = rows.find((r) => r.type === "summary");
  const dailyRows = rows.filter((r) => r.type === "daily");

  return {
    summary: summaryRow ? toAggregate(summaryRow) : {
      totalPV: 0,
      totalUV: 0,
      adsPV: 0,
      adsUV: 0,
      organicPV: 0,
      organicUV: 0,
      directPV: 0,
      socialPV: 0,
      referralPV: 0,
    },
    daily: dailyRows.map((r) => toDaily(r as DailyRow)),
  };
}

/**
 * 单独查询 hourly 数据（仅 day 视图使用）
 */
export async function queryHourly(start: Date, end: Date): Promise<Array<{ hour: number; pv: number }>> {
  const rows = await prisma.$queryRawUnsafe<HourlyRow[]>(
    `SELECT EXTRACT(HOUR FROM created_at)::int AS hour, COUNT(*)::bigint AS pv 
     FROM page_views
     WHERE created_at >= $1 AND created_at < $2 AND ${FILTER}
     GROUP BY 1 ORDER BY 1`,
    start,
    end
  );
  return rows.map((r) => ({ hour: r.hour, pv: Number(r.pv) }));
}
