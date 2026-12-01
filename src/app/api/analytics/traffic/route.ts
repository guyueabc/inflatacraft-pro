import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/admin-auth";
import { addUtcDays, resolveTrafficWindow } from "@/lib/analytics/date-range";
import { queryTrafficUnified, type AggregateResult } from "@/lib/analytics/queries";

function stats(row: AggregateResult, dayCount: number) {
  return {
    totalPV: row.totalPV,
    totalUV: row.totalUV,
    adsPV: row.adsPV,
    adsUV: row.adsUV,
    organicPV: row.organicPV,
    organicUV: row.organicUV,
    directPV: row.directPV,
    socialPV: row.socialPV,
    referralPV: row.referralPV,
    avgDailyPV: Math.round(row.totalPV / Math.max(dayCount, 1)),
  };
}

export async function GET(request: NextRequest) {
  const startTime = Date.now();
  const unauthorized = await requireAdmin();
  if (unauthorized) return unauthorized;
  try {
    const params = new URL(request.url).searchParams;
    const resolved = resolveTrafficWindow({
      view: params.get("view"),
      date: params.get("date"),
      start: params.get("start"),
      end: params.get("end"),
    });
    if (!resolved.ok) return NextResponse.json({ error: resolved.error }, { status: 400 });
    const { view, start, end, days } = resolved;

    const compare = params.get("compare") === "true";
    const previousStart = compare ? addUtcDays(start, -days) : undefined;
    const previousEnd = compare ? start : undefined;

    // 优化：单次统一查询返回 current + previous + hourly
    const data = await queryTrafficUnified({
      currentStart: start,
      currentEnd: end,
      previousStart,
      previousEnd,
      includeDaily: true,
      includeHourly: view === "day",
    });

    const currentStats = stats(data.current.summary, days);
    const peak = data.current.daily.reduce(
      (best, item) => (item.pv > (best?.pv || -1) ? item : best),
      data.current.daily[0]
    );

    const serverTime = Date.now() - startTime;
    console.log(`[TrafficAPI] Server execution: ${serverTime}ms`);

    return NextResponse.json({
      view,
      timezone: "UTC",
      start: start.toISOString(),
      end: end.toISOString(),
      date: start.toISOString().slice(0, 10),
      stats:
        view === "day"
          ? {
              pv: currentStats.totalPV,
              uv: currentStats.totalUV,
              adsPV: currentStats.adsPV,
              organicPV: currentStats.organicPV,
              directPV: currentStats.directPV,
              socialPV: currentStats.socialPV,
              referralPV: currentStats.referralPV,
            }
          : { ...currentStats, peakPV: peak?.pv || 0, peakDate: peak?.date || "" },
      daily: data.current.daily,
      hourly: data.hourly,
      compare: data.previous
        ? {
            previous: stats(data.previous.summary, days),
            pvGrowth: data.previous.summary.totalPV
              ? (((data.current.summary.totalPV - data.previous.summary.totalPV) / data.previous.summary.totalPV) * 100).toFixed(1)
              : null,
            uvGrowth: data.previous.summary.totalUV
              ? (((data.current.summary.totalUV - data.previous.summary.totalUV) / data.previous.summary.totalUV) * 100).toFixed(1)
              : null,
          }
        : null,
    });
  } catch (error: unknown) {
    console.error("[TrafficAPI]", error);
    return NextResponse.json({ code: "TRAFFIC_READ_FAILED", error: "Traffic data unavailable" }, { status: 500 });
  }
}
