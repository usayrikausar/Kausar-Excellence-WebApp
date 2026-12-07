import { Fragment } from "react";
import { cn, formatRM } from "@/lib/utils";
import { hibahStanding, KONVENSYEN_TARGETS } from "@/lib/konvensyen";
import { monthLabel, shiftMonth } from "@/lib/period";
import type { GroupAwardRow } from "@/lib/data";

const T = KONVENSYEN_TARGETS;
const k = (n: number) => `RM${n / 1000}k`;

/** "short RM12,000" / "short 9 cases" — or a tick once the target is met. */
function Short({
  value,
  target,
  money,
  unit,
}: {
  value: number;
  target: number;
  money?: boolean;
  unit?: string;
}) {
  if (value >= target)
    return <span className="font-semibold text-success">✓ met</span>;
  const gap = target - value;
  return (
    <span className="text-red-700">
      short {money ? formatRM(gap) : `${gap} ${unit ?? ""}`.trim()}
    </span>
  );
}

function Line({
  label,
  children,
}: {
  label?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="whitespace-nowrap text-[10.5px] leading-snug">
      {label && <span className="text-muted-foreground">{label} </span>}
      {children}
    </div>
  );
}

/**
 * Report card page 2 (optional): the daie's group with each person's
 * Konvensyen standing for the FY, and how far they are from each award.
 * HRT and WRT carry the rookie targets in the same column for rookies.
 */
export function GroupKonvensyenPage({
  leaderName,
  rows,
  periodText,
  isKde,
}: {
  leaderName: string;
  rows: GroupAwardRow[];
  periodText: string;
  isKde: boolean;
}) {
  const count = (fn: (r: GroupAwardRow) => boolean) => rows.filter(fn).length;
  const tiles = [
    {
      label: "HRT",
      n: count((r) => hibahStanding(r.perancangan).tier !== null),
    },
    { label: "WRT", n: count((r) => r.wasitah >= T.alWasitahKes) },
    { label: "PRT", n: count((r) => r.pusaka >= T.pusakaAmount) },
    { label: "RRT", n: count((r) => r.recruits >= T.recruits) },
    {
      label: "Rookie HRT",
      n: count((r) => r.rookie && r.perancangan >= T.rookiePerancangan),
    },
    {
      label: "Rookie WRT",
      n: count((r) => r.rookie && r.wasitah >= T.rookieAlWasitahKes),
    },
  ];

  return (
    <div className="border-t-8 border-[#E9ECF6] px-9 py-6 print:break-before-page print:border-t-0">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <div className="font-[family-name:var(--font-display)] text-lg font-bold tracking-tight text-ink">
            Group Konvensyen standing
          </div>
          <div className="text-xs text-muted-foreground">
            {leaderName} &middot; {periodText} &middot;{" "}
            {isKde
              ? "everyone under them"
              : "own group (stops at any DPM below)"}
          </div>
        </div>
        <div className="text-[11px] text-muted-foreground">
          {rows.length} {rows.length === 1 ? "person" : "people"} &middot;{" "}
          {count((r) => r.producer)} with production &middot;{" "}
          {count((r) => !r.producer)} without
        </div>
      </div>

      <div className="mt-4 grid grid-cols-3 gap-2 sm:grid-cols-6">
        {tiles.map((t) => (
          <div key={t.label} className="rounded border border-border px-3 py-2">
            <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
              {t.label}
            </div>
            <div className="font-[family-name:var(--font-display)] text-lg font-extrabold tabular-nums text-ink">
              {t.n}
            </div>
          </div>
        ))}
      </div>

      {rows.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">
          No one in the group yet.
        </p>
      ) : (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full border-collapse text-[12px]">
            <thead>
              <tr className="border-b border-border text-left text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="px-2 py-2">Name</th>
                <th className="px-2 py-2">HRT · Perancangan</th>
                <th className="px-2 py-2">WRT · Al-Wasitah</th>
                <th className="px-2 py-2">PRT · Kes Pusaka</th>
                <th className="px-2 py-2">RRT · Recruits</th>
              </tr>
            </thead>
            <tbody className="tabular-nums">
              {rows.map((r, i) => {
                const h = hibahStanding(r.perancangan);
                const firstWithout =
                  !r.producer && (i === 0 || rows[i - 1].producer);
                return (
                  <Fragment key={r.uid}>
                    {firstWithout && (
                      <tr className="break-inside-avoid">
                        <td
                          colSpan={5}
                          className="bg-muted/60 px-2 py-1.5 text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground"
                        >
                          No production yet this FY
                        </td>
                      </tr>
                    )}
                    <tr
                      className={cn(
                        "break-inside-avoid border-b border-border/70 align-top",
                        !r.producer && "text-muted-foreground",
                      )}
                    >
                      <td className="px-2 py-1.5">
                        <div className="font-medium text-ink">{r.name}</div>
                        <div className="text-[10.5px] text-muted-foreground">
                          {r.daieId} &middot; {r.rank}
                          {r.rookie && (
                            <span className="ml-1 rounded bg-accent/20 px-1 font-semibold text-ink">
                              Rookie
                            </span>
                          )}
                        </div>
                        <div className="text-[10.5px] text-muted-foreground">
                          {r.relation === "self"
                            ? "This daie"
                            : r.relation === "direct"
                              ? "Direct recruit"
                              : `Indirect · via ${r.recruiterName ?? "—"}`}
                        </div>
                        {r.groupUntil && (
                          <div className="text-[10.5px] font-medium text-ink">
                            In this group until {monthLabel(shiftMonth(r.groupUntil, -1))}
                          </div>
                        )}
                      </td>
                      <td className="px-2 py-1.5">
                        <div className="text-ink">
                          {formatRM(r.perancangan)}
                        </div>
                        <Line>
                          {h.tier !== null && (
                            <span className="font-semibold text-success">
                              ✓ {k(h.tier)}{" "}
                            </span>
                          )}
                          {h.next !== null ? (
                            <span
                              className={cn(h.tier === null && "text-red-700")}
                            >
                              short {formatRM(h.short)} to {k(h.next)}
                            </span>
                          ) : (
                            <span className="text-success">top tier</span>
                          )}
                        </Line>
                        {r.rookie && (
                          <Line label={`Rookie ${k(T.rookiePerancangan)}:`}>
                            <Short
                              value={r.perancangan}
                              target={T.rookiePerancangan}
                              money
                            />
                          </Line>
                        )}
                      </td>
                      <td className="px-2 py-1.5">
                        <div className="text-ink">
                          {r.wasitah}/{T.alWasitahKes}
                        </div>
                        <Line>
                          <Short
                            value={r.wasitah}
                            target={T.alWasitahKes}
                            unit="cases"
                          />
                        </Line>
                        {r.rookie && (
                          <Line
                            label={`Rookie ${r.wasitah}/${T.rookieAlWasitahKes}:`}
                          >
                            <Short
                              value={r.wasitah}
                              target={T.rookieAlWasitahKes}
                              unit="cases"
                            />
                          </Line>
                        )}
                      </td>
                      <td className="px-2 py-1.5">
                        <div className="text-ink">{formatRM(r.pusaka)}</div>
                        <Line>
                          <Short
                            value={r.pusaka}
                            target={T.pusakaAmount}
                            money
                          />
                        </Line>
                      </td>
                      <td className="px-2 py-1.5">
                        <div className="text-ink">
                          {r.recruits}/{T.recruits}
                        </div>
                        <Line>
                          <Short
                            value={r.recruits}
                            target={T.recruits}
                            unit={
                              T.recruits - r.recruits === 1
                                ? "recruit"
                                : "recruits"
                            }
                          />
                        </Line>
                      </td>
                    </tr>
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <p className="mt-3 text-[10.5px] leading-relaxed text-muted-foreground">
        Konvensyen period {periodText}. HRT: total Perancangan, tiers RM100k /
        RM300k / RM500k / RM600k. WRT: {T.alWasitahKes} Al-Wasitah cases (all
        packages). PRT: {formatRM(T.pusakaAmount)} Kes Pusaka. RRT: {T.recruits}{" "}
        direct recruits who joined in the period. Rookies (licensed in the
        period) also show Rookie HRT ({formatRM(T.rookiePerancangan)}{" "}
        Perancangan) and Rookie WRT ({T.rookieAlWasitahKes} cases). Awards are
        personal, so the figures are each person&rsquo;s whole period; someone
        promoted to DPM during the period is listed with the month they left
        this group.
      </p>
    </div>
  );
}
