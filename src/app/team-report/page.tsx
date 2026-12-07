import { requireDaie } from "@/lib/auth/session";
import { getTeamReportRows, getUnits } from "@/lib/data";
import { currentMonthKey } from "@/lib/scoring";
import { ReportCardPrintButton } from "@/components/daie/report-card-print-button";
import { BackToAppButton } from "@/components/daie/back-to-app-button";
import { ReportPeriodSelect } from "@/components/daie/report-period-select";
import { TeamReportTable } from "@/components/daie/team-report-table";
import { malaysiaToday, yoyWindow } from "@/lib/yoy";
import { monthLabel, periodLabel, resolvePeriod } from "@/lib/period";
import { unitLabel } from "@/lib/constants";
import { formatRM } from "@/lib/utils";

export default async function TeamReportPage({
  searchParams,
}: {
  searchParams: Promise<{ month?: string; period?: string; from?: string; to?: string; view?: string }>;
}) {
  const user = await requireDaie();
  const query = await searchParams;
  const period = resolvePeriod(query, currentMonthKey());
  const initialView = query.view === "producers" || query.view === "sales" || query.view === "konvensyen" || query.view === "yoy" ? query.view : "traffic";

  const [{ rows, dpmGroups }, units] = await Promise.all([getTeamReportRows(user, period), getUnits()]);
  const unitCount = new Set(rows.map((r) => r.unitId)).size;

  return (
    <div className="min-h-full bg-[#E9ECF6] px-4 py-8 print:bg-white print:p-0">
      <div className="mx-auto mb-5 flex max-w-[1100px] flex-wrap items-center justify-between gap-3 print:hidden">
        <div className="flex items-center gap-2">
          <BackToAppButton />
          <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-white px-3 py-1.5 text-xs font-semibold text-muted-foreground">
            <span className="h-1.5 w-1.5 rounded-full bg-accent" /> Team report
          </span>
        </div>
        <div className="flex items-center gap-2">
          <ReportPeriodSelect basePath="/team-report" period={period} />
          <ReportCardPrintButton />
        </div>
      </div>

      <div className="mx-auto max-w-[1100px] overflow-hidden rounded-md bg-white text-[#1c1e26] shadow-sm print:max-w-none print:overflow-visible print:rounded-none print:shadow-none">
        <div className="bg-[linear-gradient(135deg,var(--color-navy-900)_0%,var(--color-navy-700)_100%)] px-9 py-6 text-white">
          <div className="font-[family-name:var(--font-display)] text-xl font-extrabold tracking-tight">
            Kausar<span className="text-accent">.</span> Group
          </div>
          <div className="mt-3.5 font-[family-name:var(--font-display)] text-2xl font-bold tracking-tight">Team Report</div>
          <div className="mt-1 text-[13px] text-navy-100">
            {user.name}, {user.rank} &middot; {unitCount > 1 ? `${unitCount} units` : unitCount === 1 ? "1 unit" : "No downline"} &middot; {periodLabel(period)}
          </div>
        </div>

        <TeamReportTable
          rows={rows}
          units={units}
          showUnit={unitCount > 1}
          yoyWindow={yoyWindow(malaysiaToday())}
          periodLabel={periodLabel(period)}
          trafficMonthLabel={period.kind === "month" ? null : monthLabel(period.to)}
          initialView={initialView}
        />

        {dpmGroups.length > 0 && (
          <div className="border-t border-border px-6 py-5 print:break-inside-avoid">
            <div className="font-[family-name:var(--font-display)] text-base font-bold text-ink">DPM groups under you</div>
            <p className="mt-1 text-xs text-muted-foreground">
              When someone in your line is promoted to DPM, they and their whole team form their own group from the month of promotion. Their figures here
              are from that month (for information only). What they produced before it is counted in your group above. {periodLabel(period)}.
            </p>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full border-collapse text-[12.5px]">
                <thead>
                  <tr className="border-b border-border text-left text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground">
                    <th className="px-3 py-2">DPM</th>
                    <th className="px-3 py-2">Kod</th>
                    {unitCount > 1 && <th className="px-3 py-2">Unit</th>}
                    <th className="px-3 py-2 text-right">People</th>
                    <th className="px-3 py-2 text-right">Perancangan</th>
                    <th className="px-3 py-2 text-right">Wasitah</th>
                    <th className="px-3 py-2 text-right">Kes Pusaka</th>
                  </tr>
                </thead>
                <tbody className="tabular-nums">
                  {dpmGroups.map((g) => (
                    <tr key={g.uid} className="border-b border-border/60">
                      <td className="px-3 py-2 font-medium text-ink">{g.name}</td>
                      <td className="px-3 py-2 text-muted-foreground">{g.daieId}</td>
                      {unitCount > 1 && <td className="px-3 py-2 text-muted-foreground">{unitLabel(g.unitId, units)}</td>}
                      <td className="px-3 py-2 text-right text-ink">{g.people}</td>
                      <td className="px-3 py-2 text-right text-ink">{formatRM(g.perancangan)}</td>
                      <td className="px-3 py-2 text-right text-ink">{g.wasitah}</td>
                      <td className="px-3 py-2 text-right text-ink">{formatRM(g.pusaka)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
