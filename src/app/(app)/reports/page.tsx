import Link from "next/link";
import { Users, FileText, Trophy, BarChart3 } from "lucide-react";
import { requireDaie } from "@/lib/auth/session";
import {
  getSalesSummaryFor,
  splitOwnGroup,
  getSaleEntriesForUids,
  getTeamWithTotalsFor,
  getMonthlyScoresForUids,
  getUnits,
  canSwitchScope,
  resolveViewScope,
  scopeOptions,
  getScopeMembers,
  getUnitSalesTotals,
  getSaleEntriesForUnit,
} from "@/lib/data";
import { UNIT_LABELS } from "@/lib/constants";
import { unitLabel } from "@/lib/constants";
import { currentMonthKey, type MonthKey } from "@/lib/scoring";
import { KpiTile } from "@/components/daie/kpi-tile";
import { SalesComparison } from "@/components/daie/sales-totals";
import { ExportSalesCsvButton } from "@/components/daie/export-sales-csv-button";
import { PersonalProductionReport } from "@/components/daie/personal-production-report";
import { TopProducersTable } from "@/components/daie/top-producers-table";
import { TeamTrafficLightTable } from "@/components/daie/team-traffic-light-table";
import { UnitProductionTable } from "@/components/daie/unit-production-table";
import { ReportCardMonthSelect } from "@/components/daie/report-card-month-select";
import { ScopeSwitcher } from "@/components/daie/scope-switcher";
import { ComingSoon } from "@/components/daie/coming-soon";

function monthLabel(monthKey: MonthKey) {
  const [y, m] = monthKey.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString("en-MY", { month: "long", year: "numeric" });
}

// The real Reports builder (fully customizable columns/sorting/filters,
// qualifiers, and — once Activities exists — PIPPPAS process/open-close case
// status) is bigger Phase 2 scope that needs its own design pass. This ships
// the concrete, buildable slice of that vision now: personal monthly
// production with highest-month/biggest-case highlights, and a sortable
// team ranking — both real, backed by actual sale entries, not placeholders.
// "Top clients" isn't here because no sale entry captures a client name yet
// — that needs a schema/form change first, not something to fake.
//
// KDEs and Group Admin get an Overall / My group switcher (see ViewScope in
// lib/data.ts). A KDE's "Overall" is totals only: unit comparison and group
// totals, no other unit's daie by name.
export default async function ReportsPage({ searchParams }: { searchParams: Promise<{ month?: string; scope?: string }> }) {
  const user = await requireDaie();
  const { month: monthParam, scope: scopeParamValue } = await searchParams;
  const monthKey: MonthKey = monthParam && /^\d{4}-\d{2}$/.test(monthParam) ? monthParam : currentMonthKey();
  const scope = resolveViewScope(user, scopeParamValue);
  const totalsOnly = scope.kind === "overall";

  const [members, units] = await Promise.all([getScopeMembers(user, scope), getUnits()]);
  // A Group Admin viewing a unit that isn't their own shouldn't have their
  // personal production folded into that unit's group total.
  const includeSelf = scope.kind !== "unit" || scope.unitId === user.unitId;
  const [summary, team, unitTotals] = await Promise.all([
    // A DPM's or DM's group stops at the next DPM (splitOwnGroup); the team list below still shows everyone.
    getSalesSummaryFor(user, scope.kind === "lineage" ? splitOwnGroup(user, members).own : members, includeSelf),
    getTeamWithTotalsFor(members),
    scope.kind === "lineage" ? Promise.resolve(null) : getUnitSalesTotals(),
  ]);
  const { personalTotals, groupStatusCounts } = summary;
  // Unit-level totals count each sale toward the unit the daie belonged to
  // when it happened (the Konvensyen sheet's rule), not where they sit today.
  const groupTotals = scope.kind === "unit" && unitTotals ? (unitTotals.get(scope.unitId) ?? summary.groupTotals) : summary.groupTotals;
  const everyone = [user, ...members];
  const unitRows = unitTotals
    ? Object.keys(UNIT_LABELS).map((unitId) => {
        const t = unitTotals.get(unitId);
        return {
          unitId,
          salesTotal: t?.perancangan ?? 0,
          wasitahTotal: t?.pengurusanTotal ?? 0,
          pusakaTotal: (t?.kesPusakaBesar ?? 0) + (t?.kesPusakaKecil ?? 0),
          collectionTotal: t?.collectionTotal ?? 0,
          count: everyone.filter((m) => m.unitId === unitId).length,
        };
      })
    : null;
  const groupLabel =
    scope.kind === "overall" ? "Kausar Group (overall)" : scope.kind === "unit" ? `${unitLabel(scope.unitId, units)} total` : undefined;

  const [personalEntries, groupEntries] = await Promise.all([
    getSaleEntriesForUids([user.uid]),
    scope.kind === "unit"
      ? getSaleEntriesForUnit(scope.unitId)
      : team.length > 0 && !totalsOnly
        ? getSaleEntriesForUids([...(includeSelf ? [user.uid] : []), ...team.map((m) => m.uid)])
        : Promise.resolve([]),
  ]);

  const scoresByUid = totalsOnly ? null : await getMonthlyScoresForUids(team.map((m) => m.uid), monthKey);
  const teamScores = scoresByUid
    ? team.map((member) => ({ uid: member.uid, name: member.name, daieId: member.daieId, score: scoresByUid.get(member.uid)! }))
    : [];

  return (
    <div className="space-y-6">
      {canSwitchScope(user) && <ScopeSwitcher basePath="/reports" {...scopeOptions(user, scope, units)} />}

      <div className="max-w-xs">
        <KpiTile
          label={scope.kind === "overall" ? "Kausar Group daie" : scope.kind === "unit" ? `${unitLabel(scope.unitId, units)} daie` : "My recruitment total"}
          value={String(members.length)}
          icon={Users}
          accent="accent"
          subtitle={
            groupStatusCounts ? (
              <>
                <span className="font-semibold text-success">{groupStatusCounts.active} active</span>
                {" · "}
                <span className="font-semibold text-red-700">{groupStatusCounts.expired} expired</span>
              </>
            ) : undefined
          }
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="w-48">
          <ReportCardMonthSelect basePath="/reports" monthKey={monthKey} />
        </div>
        <div className="flex flex-wrap gap-2">
          {canSwitchScope(user) && (
            <Link
              href="/reports/konvensyen"
              className="inline-flex items-center gap-1.5 rounded-md border border-primary bg-primary px-3 py-1.5 text-sm font-semibold text-white hover:bg-primary/90"
            >
              <Trophy className="h-4 w-4" /> Konvensyen &amp; FY
            </Link>
          )}
          {canSwitchScope(user) && (
            <Link
              href="/reports/analytics"
              className="inline-flex items-center gap-1.5 rounded-md border border-primary bg-primary px-3 py-1.5 text-sm font-semibold text-white hover:bg-primary/90"
            >
              <BarChart3 className="h-4 w-4" /> Group analytics
            </Link>
          )}
          {team.length > 0 && scope.kind === "lineage" && (
            <Link
              href="/team-report"
              target="_blank"
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-white px-3 py-1.5 text-sm font-medium text-ink hover:bg-muted"
            >
              <FileText className="h-4 w-4" /> Print team report
            </Link>
          )}
          {team.length > 0 && scope.kind === "lineage" && (
            <Link
              href="/team-report?view=producers"
              target="_blank"
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-white px-3 py-1.5 text-sm font-medium text-ink hover:bg-muted"
            >
              <Trophy className="h-4 w-4" /> Producers this month
            </Link>
          )}
          <ExportSalesCsvButton personalTotals={personalTotals} groupTotals={groupTotals} />
        </div>
      </div>
      <SalesComparison personalTotals={personalTotals} groupTotals={groupTotals} groupStatusCounts={groupStatusCounts} groupLabel={groupLabel} />
      {unitRows && (scope.kind === "all" || scope.kind === "overall") ? (
        <UnitProductionTable rows={unitRows} units={units} />
      ) : (
        <UnitProductionTable team={team} units={units} />
      )}

      <PersonalProductionReport entries={personalEntries} title="My Production" />
      {!totalsOnly && team.length > 0 && (
        <PersonalProductionReport entries={groupEntries} title={groupLabel ? `${groupLabel} Production` : "My Total Group Production"} />
      )}
      {!totalsOnly && team.length > 0 && <TopProducersTable producers={team} />}
      {!totalsOnly && team.length > 0 && <TeamTrafficLightTable rows={teamScores} monthLabel={monthLabel(monthKey)} />}

      <ComingSoon title="Reports (full customizable builder)" phase={2} />
    </div>
  );
}
