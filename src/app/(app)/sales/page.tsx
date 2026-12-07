import { requireDaie } from "@/lib/auth/session";
import {
  getSalesSummary,
  getProspectsForUid,
  getDownline,
  splitOwnGroup,
  countedInGroup,
  pickViewedDaie,
  getSaleEntriesForUids,
  getCollectionEntriesForUid,
  getRecentEntriesForUid,
  getOwnCasesForUid,
  getCollectionEntriesForUids,
  getGoal,
  getUnits,
  canSwitchScope,
  resolveViewScope,
  scopeOptions,
  getScopeMembers,
  getGroupSalesByMonth,
} from "@/lib/data";
import { UNIT_LABELS, unitLabel } from "@/lib/constants";
import { formatRM } from "@/lib/utils";
import { KONVENSYEN_PERIOD } from "@/lib/konvensyen";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ScopeSwitcher } from "@/components/daie/scope-switcher";
import { currentMonthKey } from "@/lib/scoring";
import { inPeriod, periodLabel, resolvePeriod } from "@/lib/period";
import { PerancanganForm, PengurusanForm, KesPusakaForm } from "@/components/daie/sales-forms";
import { RecordButtons } from "@/components/daie/record-buttons";
import { RecentEntriesCard } from "@/components/daie/recent-entries-card";
import { SalesComparison } from "@/components/daie/sales-totals";
import { ExportSalesCsvButton } from "@/components/daie/export-sales-csv-button";
import { SalesTrackingCard } from "@/components/daie/sales-tracking-card";
import { DaiePicker } from "@/components/daie/daie-picker";
import { ReportPeriodSelect } from "@/components/daie/report-period-select";

export default async function SalesPage({ searchParams }: { searchParams: Promise<{ month?: string; period?: string; from?: string; to?: string; daie?: string; scope?: string }> }) {
  const user = await requireDaie();
  const params = await searchParams;
  const { daie: daieParam, scope: scopeParamValue } = params;
  const scope = resolveViewScope(user, scopeParamValue);
  const totalsOnly = scope.kind === "overall";
  const period = resolvePeriod(params, currentMonthKey());

  const [{ personalTotals, groupTotals, groupStatusCounts }, allProspects, downline, recentEntries, ownCases] = await Promise.all([
    getSalesSummary(user),
    getProspectsForUid(user.uid),
    getDownline(user),
    getRecentEntriesForUid(user.uid),
    getOwnCasesForUid(user.uid),
  ]);
  // Only prospects still in play are worth linking a new sale/collection to.
  const prospects = allProspects.filter((p) => p.status === "active").map((p) => ({ id: p.id, name: p.name }));

  // Sales tracking: the viewer's own by default; an upline/mentor can pick
  // anyone in their downline (any depth). A KDE picks from their whole unit
  // ("My group"); "Overall" adds per-unit totals but still only lets them
  // open their own unit's daie by name.
  const [members, units] = await Promise.all([getScopeMembers(user, scope), getUnits()]);
  const pickable = totalsOnly ? members.filter((m) => m.unitId === user.unitId) : members;
  const viewed = pickViewedDaie(user, pickable, daieParam);
  // Group sales: a KDE's whole unit / downline; a DPM's or DM's own group,
  // which stops at the next DPM from that DPM's promotion month (splitOwnGroup).
  const viewedDownline =
    viewed.uid === user.uid
      ? scope.kind === "lineage" ? splitOwnGroup(user, pickable).own : pickable
      : splitOwnGroup(viewed, await getDownline(viewed)).own;
  // Same FY-start window Home's dashboard asks for, so both share one cached read.
  const fyStart = KONVENSYEN_PERIOD.start.slice(0, 7);
  // Per unit, summed over the period (one row per unit).
  const unitMonthRows = totalsOnly
    ? Object.values(
        (await getGroupSalesByMonth(period.from < fyStart ? period.from : fyStart))
          .filter((r) => inPeriod(`${r.monthKey}-01`, period))
          .reduce<Record<string, { unitId: string; perancangan: number; pengurusan: number; pusaka: number }>>((acc, r) => {
            const u = (acc[r.unitId] ??= { unitId: r.unitId, perancangan: 0, pengurusan: 0, pusaka: 0 });
            u.perancangan += r.perancangan;
            u.pengurusan += r.pengurusan;
            u.pusaka += r.pusaka;
            return acc;
          }, {}),
      )
    : null;
  const groupUids = viewedDownline.length > 0 ? [viewed.uid, ...viewedDownline.map((m) => m.uid)] : null;
  const [viewedEntries, viewedCollections, viewedGoal, groupEntries, groupCollections] = await Promise.all([
    getSaleEntriesForUids([viewed.uid]),
    getCollectionEntriesForUid(viewed.uid),
    getGoal(viewed.uid),
    groupUids ? getSaleEntriesForUids(groupUids).then((e) => countedInGroup(e, viewed, viewedDownline)) : Promise.resolve(null),
    groupUids ? getCollectionEntriesForUids(groupUids).then((c) => countedInGroup(c, viewed, viewedDownline)) : Promise.resolve(null),
  ]);
  const pickerOptions = [user, ...pickable]
    .map((m) => ({ uid: m.uid, name: m.name, daieId: m.daieId, rank: m.rank }))
    .sort((a, b) => (a.uid === user.uid ? -1 : b.uid === user.uid ? 1 : a.name.localeCompare(b.name)));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-[family-name:var(--font-display)] text-2xl font-bold text-ink">Sales & Collection</h1>
        <p className="text-sm text-muted-foreground">Record a new entry, then check your running totals below.</p>
      </div>

      {/* Phone: four buttons to the full-screen forms; desktop: the forms inline. */}
      <div className="lg:hidden">
        <RecordButtons from="/sales" />
      </div>
      <div className="hidden items-start gap-4 lg:grid lg:grid-cols-2 2xl:grid-cols-3">
        <PerancanganForm uid={user.uid} prospects={prospects} cases={ownCases} />
        <PengurusanForm uid={user.uid} prospects={prospects} />
        <KesPusakaForm uid={user.uid} prospects={prospects} />
      </div>

      <RecentEntriesCard entries={recentEntries} />

      <div className="hidden justify-end lg:flex">
        <ExportSalesCsvButton personalTotals={personalTotals} groupTotals={groupTotals} />
      </div>
      <SalesComparison personalTotals={personalTotals} groupTotals={groupTotals} groupStatusCounts={groupStatusCounts} />

      <section className="space-y-3">
        {canSwitchScope(user) && <ScopeSwitcher basePath="/sales" {...scopeOptions(user, scope, units)} />}
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="font-[family-name:var(--font-display)] text-lg font-bold text-ink">Sales report card</h2>
            <p className="text-sm text-muted-foreground">
              {pickable.length > 0 ? "Track your own sales or pick anyone in your team." : "Your sales for the month or period you choose."}
            </p>
          </div>
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            {pickable.length > 0 && (
              <DaiePicker basePath="/sales" selfUid={user.uid} selectedUid={viewed.uid} options={pickerOptions} />
            )}
            <ReportPeriodSelect basePath="/sales" period={period} />
          </div>
        </div>
        <SalesTrackingCard
          uid={viewed.uid}
          name={viewed.uid === user.uid ? `${viewed.name} (me)` : `${viewed.name} · ${viewed.daieId} · ${viewed.rank}`}
          period={period}
          entries={viewedEntries}
          collections={viewedCollections}
          groupEntries={groupEntries}
          groupCollections={groupCollections}
          salesGoal={viewedGoal?.salesGoal ?? null}
        />

        {unitMonthRows && (
          <Card>
            <CardHeader>
              <CardTitle>Kausar Group by unit · {periodLabel(period)}</CardTitle>
            </CardHeader>
            {/* Phone: one line per unit */}
            <CardContent className="space-y-2 lg:hidden">
              {Object.keys(UNIT_LABELS).map((unitId) => {
                const r = unitMonthRows.find((x) => x.unitId === unitId);
                return (
                  <div key={unitId} className="rounded-lg border border-border p-3 text-sm">
                    <p className="font-semibold text-ink">{unitLabel(unitId, units)}</p>
                    <p className="mt-0.5 text-xs tabular-nums text-muted-foreground">
                      {formatRM(r?.perancangan ?? 0)} Perancangan · {r?.pengurusan ?? 0} kes Wasitah · {formatRM(r?.pusaka ?? 0)} Pusaka
                    </p>
                  </div>
                );
              })}
              <div className="rounded-lg bg-muted p-3 text-sm">
                <p className="font-bold text-ink">Kausar Group (TGS)</p>
                <p className="mt-0.5 text-xs font-semibold tabular-nums text-ink">
                  {formatRM(unitMonthRows.reduce((a, r) => a + r.perancangan, 0))} Perancangan · {unitMonthRows.reduce((a, r) => a + r.pengurusan, 0)} kes · {formatRM(unitMonthRows.reduce((a, r) => a + r.pusaka, 0))} Pusaka
                </p>
              </div>
            </CardContent>
            <CardContent className="hidden overflow-x-auto p-0 lg:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Unit</TableHead>
                    <TableHead className="text-right">Perancangan</TableHead>
                    <TableHead className="text-right">Pengurusan</TableHead>
                    <TableHead className="text-right">Kes Pusaka</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody className="tabular-nums">
                  {Object.keys(UNIT_LABELS).map((unitId) => {
                    const r = unitMonthRows.find((x) => x.unitId === unitId);
                    return (
                      <TableRow key={unitId}>
                        <TableCell className="font-medium">{unitLabel(unitId, units)}</TableCell>
                        <TableCell className="text-right">{formatRM(r?.perancangan ?? 0)}</TableCell>
                        <TableCell className="text-right">{r?.pengurusan ?? 0} kes</TableCell>
                        <TableCell className="text-right">{formatRM(r?.pusaka ?? 0)}</TableCell>
                      </TableRow>
                    );
                  })}
                  <TableRow className="font-bold">
                    <TableCell>Kausar Group (TGS)</TableCell>
                    <TableCell className="text-right">{formatRM(unitMonthRows.reduce((a, r) => a + r.perancangan, 0))}</TableCell>
                    <TableCell className="text-right">{unitMonthRows.reduce((a, r) => a + r.pengurusan, 0)} kes</TableCell>
                    <TableCell className="text-right">{formatRM(unitMonthRows.reduce((a, r) => a + r.pusaka, 0))}</TableCell>
                  </TableRow>
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        )}
      </section>
    </div>
  );
}
