import "server-only";

// Server-side Firestore reads for Server Components, via the Admin SDK
// (bypasses firestore.rules). This is safe here the same way it is in
// rotan-pantang-spa's lib/auth.ts: every page/layout that calls these has
// already been through requireDaie()/requireGroupAdmin() in
// lib/auth/session.ts, and the lineage-scoping below re-implements the same
// "own lineage or group admin" logic the rules enforce for direct client
// reads/writes (sales & collection entry, bulletin posting).

import { adminDb } from "@/lib/firebase/admin";
import type {
  CurrentUser,
  GroupWindow,
  SaleDoc,
  SaleEntry,
  CollectionDoc,
  BulletinDoc,
  BulletinEntry,
  MarketingDoc,
  MarketingEntry,
  ContestDoc,
  ContestProgressDoc,
  GoalDoc,
  AchievementDoc,
  ProspectDoc,
  ProspectUpdateDoc,
  ProspectUpdateEntry,
  ActivityDoc,
  ActivityEntry,
  WasitahSubscriptionDoc,
  CollectionEntry,
  TrainingDoc,
  TrainingWithId,
  TrainingAttendanceDoc,
  TrainingAttendanceEntry,
} from "@/lib/types";
import { computeOnboardingStatus, type OnboardingStatus } from "@/lib/onboarding";
import { UNIT_LABELS } from "@/lib/constants";
import { formatRM, isActiveStatus } from "@/lib/utils";
import { computeMonthlyScore, type MonthKey, type MonthlyScore } from "@/lib/scoring";
import { computeDpmPromotionStatus, type DpmPromotionStatus, type RecruitInput } from "@/lib/promotion";
import { isRookieEligible, isWithinKonvensyenPeriod, joinedInKonvensyenPeriod, KONVENSYEN_PERIOD, konvensyenFromSales, type KonvensyenCriterion, type KonvensyenRow } from "@/lib/konvensyen";
import type { AnalyticsMember, AnalyticsSale } from "@/lib/group-analytics";
import { malaysiaToday, prevFyPerancangan, ytdPerancangan, yoyWindow } from "@/lib/yoy";
import type { CaseOption } from "@/lib/sale-details";
import { inPeriod, type Period } from "@/lib/period";
import type { QueryDocumentSnapshot, DocumentData } from "firebase-admin/firestore";

/**
 * Builds a plain CurrentUser from a Firestore doc — explicitly, not via
 * `...doc.data()`. A raw spread carries over Timestamp class instances
 * (createdAt), which Next.js refuses to pass from a Server Component into
 * any of the Client Components these lists eventually feed (team table,
 * admin user table, create/edit-user forms).
 */
function toCurrentUser(doc: QueryDocumentSnapshot<DocumentData>): CurrentUser {
  const data = doc.data();
  return {
    uid: doc.id,
    daieId: data.daieId,
    name: data.name,
    email: data.email,
    rank: data.rank,
    unitId: data.unitId,
    uplineId: data.uplineId ?? null,
    lineagePath: data.lineagePath ?? [],
    structureType: data.structureType,
    subscriptionStatus: data.subscriptionStatus,
    isGroupAdmin: data.isGroupAdmin === true,
    isLdpMember: data.isLdpMember === true,
    region: data.region ?? "central",
    dateLicensed: data.dateLicensed ?? null,
    dateExpiry: data.dateExpiry ?? null,
    sheetStatus: data.sheetStatus ?? null,
    dateJoined: data.dateJoined ?? null,
    fyHistory: data.fyHistory ?? null,
    recordOnly: data.recordOnly === true,
    isStaff: data.isStaff === true,
    dpmSince: data.dpmSince ?? null,
  };
}

export interface TeamMember extends CurrentUser {
  /** Perancangan only — Wasitah and Pusaka are their own totals below, per the requested column breakdown. */
  salesTotal: number;
  collectionTotal: number;
  /** Pengurusan (Al Wasitah) case count — every package combined. */
  wasitahTotal: number;
  /** Kes Pusaka RM — Besar + Kecil combined. */
  pusakaTotal: number;
}

export interface SalesTotals {
  /** Combined Wasiat + Hibah RM — this is THE figure used everywhere else in the app (sales totals, the DM->DPM promotion quota, Rookie Perancangan). Splitting into perancanganWasiat/perancanganHibah below never changes what this means. */
  perancangan: number; // RM
  perancanganWasiat: number; // RM — subset of perancangan
  perancanganHibah: number; // RM — subset of perancangan, for Konvensyen's Hibah Round Table
  pengurusanBerlian: number; // count
  pengurusanMutiara: number; // count
  /** Every Al Wasitah case, all packages (Berlian, Mutiara, Intan, Khairat Pusaka Silver / Gold). */
  pengurusanTotal: number; // count
  /** Cases per package (lib/sale-details WASITAH_PACKAGES); "other" for entries with no package. */
  pengurusanByPackage: Partial<Record<string, number>>;
  kesPusakaBesar: number; // RM
  kesPusakaKecil: number; // RM
  collectionTotal: number; // RM
}

export async function getUnits(): Promise<Record<string, string>> {
  const snap = await adminDb.collection("units").get();
  if (snap.empty) return UNIT_LABELS as Record<string, string>;
  const out: Record<string, string> = {};
  snap.forEach((doc) => {
    out[doc.id] = (doc.data().name as string) ?? doc.id;
  });
  return out;
}

/** Single user by uid, or null if they don't exist — for detail pages (e.g. the printable report card) keyed by uid rather than the viewer's own session. */
export async function getUserByUid(uid: string): Promise<CurrentUser | null> {
  const doc = await adminDb.collection("users").doc(uid).get();
  if (!doc.exists) return null;
  return toCurrentUser(doc as QueryDocumentSnapshot<DocumentData>);
}

/** Batched getUserByUid for a list of uids (e.g. resolving names for a training's attendance list) — chunked the same way as getSaleEntriesForUids. */
export async function getUsersByUids(uids: string[]): Promise<CurrentUser[]> {
  const unique = [...new Set(uids)];
  if (unique.length === 0) return [];
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += 30) chunks.push(unique.slice(i, i + 30));

  const results = await Promise.all(
    chunks.map((chunk) => adminDb.collection("users").where("__name__", "in", chunk).get()),
  );
  return results.flatMap((snap) => snap.docs.map(toCurrentUser));
}

/** Everyone in `user`'s downline (does NOT include `user` themself). Group admins get everyone. */
export async function getDownline(user: CurrentUser): Promise<CurrentUser[]> {
  const query = user.isGroupAdmin
    ? adminDb.collection("users")
    : adminDb.collection("users").where("lineagePath", "array-contains", user.uid);

  const snap = await query.get();
  return snap.docs.map(toCurrentUser).filter((u) => u.uid !== user.uid && !u.isStaff);
}

/** A DPM group under someone: the DPM where a line of their downline stops, and everyone under that DPM. */
export interface DpmGroup {
  leader: CurrentUser;
  members: CurrentUser[];
  /** Month the DPM's own group starts (their dpmSince); null = before the FY, so all of it. */
  from: string | null;
}

/**
 * The month from which someone leads their own group: "" for a DPM/KDE with
 * no known promotion month (always), their dpmSince month, or null for a DM.
 */
function leadsFrom(u: CurrentUser | undefined): string | null {
  if (!u || (u.rank !== "DPM" && u.rank !== "KDE")) return null;
  return u.rank === "DPM" && u.dpmSince ? u.dpmSince.slice(0, 7) : "";
}

/** The leader's own production counts in their group total from their DPM promotion month, if known. */
export function leaderGroupWindow(leader: CurrentUser): GroupWindow | null {
  if (leader.rank === "KDE" || leader.isGroupAdmin) return null;
  const from = leadsFrom(leader);
  return from ? { from, before: null } : null;
}

/** Whether a dated entry (ISO date) falls in a group window. */
export function inGroupWindow(isoDate: string, w: GroupWindow | null | undefined): boolean {
  if (!w) return true;
  const m = isoDate.slice(0, 7);
  return (w.from === null || m >= w.from) && (w.before === null || m < w.before);
}

/**
 * The entries (sales or collections) that count toward `leader`'s group
 * total: their own (from their promotion month) and each member's within the
 * member's groupWindow. `own` is splitOwnGroup(...).own.
 */
export function countedInGroup<T extends { uid: string; date: string }>(entries: T[], leader: CurrentUser, own: CurrentUser[], includeLeader = true): T[] {
  const windows = new Map<string, GroupWindow | null>(own.map((m) => [m.uid, m.groupWindow ?? null]));
  if (includeLeader) windows.set(leader.uid, leaderGroupWindow(leader));
  return entries.filter((e) => windows.has(e.uid) && inGroupWindow(e.date, windows.get(e.uid)));
}

/**
 * Who counts in a daie's group sales. A KDE's group (and a Group Admin's) is
 * everyone under them. A DPM's or DM's group stops at the next DPM down each
 * line, at every level of the chain — but only from that DPM's promotion
 * (confirmed with Wasiyyah 2026-12-07): DPM A recruits DM B; B's and B's
 * team's production counts in A's group until the month B becomes DPM, and
 * in B's own group from that month on. A DPM with no dpmSince was promoted
 * before the FY, so their line is never in A's group. A promoted daie's own
 * group likewise only counts from their promotion month.
 *
 * `own` is the group itself (excluding the daie); members who count for only
 * part of the time carry a groupWindow — use countedInGroup to total their
 * entries. `dpmGroups` are the DPM groups below, for information only.
 */
export function splitOwnGroup(leader: CurrentUser, downline: CurrentUser[]): { own: CurrentUser[]; dpmGroups: DpmGroup[] } {
  if (leader.rank === "KDE" || leader.isGroupAdmin) return { own: downline, dpmGroups: [] };
  const byUid = new Map(downline.map((m) => [m.uid, m]));
  const from = leaderGroupWindow(leader)?.from ?? null;
  const own: CurrentUser[] = [];
  const groups = new Map<string, DpmGroup>();
  for (const m of downline) {
    const i = m.lineagePath.indexOf(leader.uid);
    if (i === -1) { own.push(m); continue; }
    // The line from just below the leader down to this member: the first DPM
    // on it heads the member's DPM group; the earliest promotion on it is
    // when the member leaves the leader's group.
    let stop: string | null = null;
    let before: string | null = null;
    for (const uid of [...m.lineagePath.slice(i + 1), m.uid]) {
      const lf = leadsFrom(byUid.get(uid));
      if (lf === null) continue;
      stop ??= uid;
      if (before === null || lf < before) before = lf;
    }
    if (stop) {
      const g = groups.get(stop) ?? { leader: byUid.get(stop)!, members: [], from: leadsFrom(byUid.get(stop)) || null };
      if (stop !== m.uid) g.members.push(m);
      groups.set(stop, g);
    }
    if (before === "" || (before !== null && from !== null && before <= from)) continue;
    own.push(before === null && from === null ? m : { ...m, groupWindow: { from, before } });
  }
  return { own, dpmGroups: [...groups.values()] };
}

/**
 * Whose report a page should show when an upline/mentor passes `?daie=<uid>`:
 * that person if they're in the viewer's downline (any depth — group admins'
 * getDownline is everyone), otherwise the viewer themself. Never trusts the
 * param on its own.
 */
export function pickViewedDaie(viewer: CurrentUser, downline: CurrentUser[], daieParam: string | undefined): CurrentUser {
  if (!daieParam || daieParam === viewer.uid) return viewer;
  return downline.find((m) => m.uid === daieParam) ?? viewer;
}

/**
 * What a page shows a viewer, chosen by the Overall / My group switcher
 * (`?scope=`, see components/daie/scope-switcher.tsx):
 * - lineage: everyone else — their own downline, as always.
 * - all:     Group Admin's default — every daie in every unit, full detail.
 * - unit:    a KDE's "My group" (or a Group Admin picking one unit) —
 *            everyone FILED UNDER that unit, not just the KDE's personal
 *            lineage. Kausar Wealth's KDE is a company code most of the unit
 *            doesn't sit under, so lineage alone would show almost nobody.
 * - overall: a KDE's "Overall" — the whole Kausar Group, but totals only:
 *            pages must aggregate before anything reaches the browser and
 *            never list another unit's daie by name.
 */
export type ViewScope =
  | { kind: "lineage" }
  | { kind: "all" }
  | { kind: "unit"; unitId: string }
  | { kind: "overall" };

export function canSwitchScope(viewer: CurrentUser): boolean {
  return viewer.isGroupAdmin || viewer.rank === "KDE";
}

export function resolveViewScope(viewer: CurrentUser, param: string | undefined): ViewScope {
  if (viewer.isGroupAdmin) {
    if (param && param in UNIT_LABELS) return { kind: "unit", unitId: param };
    return { kind: "all" };
  }
  if (viewer.rank === "KDE") return param === "overall" ? { kind: "overall" } : { kind: "unit", unitId: viewer.unitId };
  return { kind: "lineage" };
}

/** The switcher's choices for this viewer, and which one `scope` is (null = the default, no `?scope=`). */
export function scopeOptions(
  viewer: CurrentUser,
  scope: ViewScope,
  units: Record<string, string>,
): { options: Array<{ value: string | null; label: string }>; selected: string | null } {
  const label = (id: string) => units[id] ?? UNIT_LABELS[id as keyof typeof UNIT_LABELS] ?? id;
  if (viewer.isGroupAdmin) {
    return {
      options: [{ value: null, label: "All units" }, ...Object.keys(UNIT_LABELS).map((id) => ({ value: id, label: label(id) }))],
      selected: scope.kind === "unit" ? scope.unitId : null,
    };
  }
  return {
    options: [
      { value: null, label: `My group · ${label(viewer.unitId)}` },
      { value: "overall", label: "Kausar Group (overall)" },
    ],
    selected: scope.kind === "overall" ? "overall" : null,
  };
}

/**
 * Everyone a scope covers, excluding the viewer. For "overall" this is the
 * whole group — callers may only use it for totals (see ViewScope).
 */
export async function getScopeMembers(viewer: CurrentUser, scope: ViewScope): Promise<CurrentUser[]> {
  if (scope.kind === "lineage" || scope.kind === "all") return getDownline(viewer);
  const snap =
    scope.kind === "unit"
      ? await adminDb.collection("users").where("unitId", "==", scope.unitId).get()
      : await adminDb.collection("users").get();
  return snap.docs.map(toCurrentUser).filter((u) => u.uid !== viewer.uid && !u.isStaff);
}

/** Whether `target` is someone the viewer may open individually (report card, daie picker). */
export function canViewDaie(viewer: CurrentUser, target: CurrentUser): boolean {
  return (
    viewer.uid === target.uid ||
    viewer.isGroupAdmin ||
    target.lineagePath.includes(viewer.uid) ||
    (viewer.rank === "KDE" && target.unitId === viewer.unitId)
  );
}

function emptySalesTotals(): SalesTotals {
  return {
    perancangan: 0,
    perancanganWasiat: 0,
    perancanganHibah: 0,
    pengurusanBerlian: 0,
    pengurusanMutiara: 0,
    pengurusanTotal: 0,
    pengurusanByPackage: {},
    kesPusakaBesar: 0,
    kesPusakaKecil: 0,
    collectionTotal: 0,
  };
}

function applySaleToTotals(totals: SalesTotals, sale: Pick<SaleDoc, "category" | "subCategory" | "amount" | "count">): void {
  if (sale.category === "perancangan") {
    totals.perancangan += sale.amount ?? 0;
    if (sale.subCategory === "hibah") totals.perancanganHibah += sale.amount ?? 0;
    else totals.perancanganWasiat += sale.amount ?? 0; // "wasiat" and legacy/unspecified entries both count as wasiat by default
  } else if (sale.category === "pengurusan") {
    if (sale.subCategory === "berlian") totals.pengurusanBerlian += sale.count ?? 0;
    if (sale.subCategory === "mutiara") totals.pengurusanMutiara += sale.count ?? 0;
    totals.pengurusanTotal += sale.count ?? 0;
    const pkg = sale.subCategory ?? "other";
    totals.pengurusanByPackage[pkg] = (totals.pengurusanByPackage[pkg] ?? 0) + (sale.count ?? 0);
  } else if (sale.category === "kesPusaka") {
    if (sale.subCategory === "besar") totals.kesPusakaBesar += sale.amount ?? 0;
    if (sale.subCategory === "kecil") totals.kesPusakaKecil += sale.amount ?? 0;
  }
}

/** Tag on sales written by the monthly Konvensyen sheet import (scripts/import-perancangan-monthly-production.mjs). */
const SHEET_IMPORT_SOURCE = "konvensyen-monthly-import";
/** Tag on Wasitah and Kes Pusaka from the group's Wasitah / Pusaka sheet (scripts/import-wasitah-pusaka-production.mjs). */
const WP_IMPORT_SOURCE = "wasitah-pusaka-import";
const IMPORT_SOURCES = new Set([SHEET_IMPORT_SOURCE, WP_IMPORT_SOURCE]);

/**
 * "The sheet replaces the app" (agreed 2026-11-16 for Perancangan, 2026-11-26
 * for Wasitah and Kes Pusaka): what a daie records in the app counts straight
 * away, but once an official sheet import covers that daie, month and
 * category, the sheet figure is used instead — so a case in both is counted
 * once. Drops the superseded app entries.
 */
function withoutSupersededSales(docs: QueryDocumentSnapshot<DocumentData>[]): QueryDocumentSnapshot<DocumentData>[] {
  const monthOf = (doc: QueryDocumentSnapshot<DocumentData>) =>
    (doc.get("sourceMonth") as string | undefined) ?? (doc.get("date") as { toDate: () => Date }).toDate().toISOString().slice(0, 7);
  const keyOf = (d: QueryDocumentSnapshot<DocumentData>) => `${d.get("uid")}|${monthOf(d)}|${d.get("category")}`;
  const covered = new Set(
    docs
      .filter((d) => (d.get("source") === SHEET_IMPORT_SOURCE && d.get("category") === "perancangan") || d.get("source") === WP_IMPORT_SOURCE)
      .map(keyOf),
  );
  return docs.filter((d) => IMPORT_SOURCES.has(d.get("source")) || !covered.has(keyOf(d)));
}

/**
 * Sales + collection totals for MANY daie in one batch — 2 queries per 30
 * uids (Firestore's "in" cap) instead of 2 queries PER PERSON. My Team and
 * Reports both used to call the single-uid version once per downline
 * member, which meant a KDE with hundreds of people triggered hundreds of
 * sequential-in-spirit query pairs on every page load; this is the same
 * batched-query shape getSaleEntriesForUids already used, just also
 * aggregating (not just listing) so the per-member totals table doesn't
 * need one query pair per row.
 */
export async function getSalesTotalsForUids(uids: string[]): Promise<Map<string, SalesTotals>> {
  const totals = new Map<string, SalesTotals>();
  if (uids.length === 0) return totals;
  for (const uid of uids) totals.set(uid, emptySalesTotals());

  const chunks: string[][] = [];
  for (let i = 0; i < uids.length; i += 30) chunks.push(uids.slice(i, i + 30));

  const [salesSnaps, collectionsSnaps] = await Promise.all([
    Promise.all(chunks.map((chunk) => adminDb.collection("sales").where("uid", "in", chunk).get())),
    Promise.all(chunks.map((chunk) => adminDb.collection("collections").where("uid", "in", chunk).get())),
  ]);

  for (const doc of withoutSupersededSales(salesSnaps.flatMap((snap) => snap.docs))) {
    const sale = doc.data() as SaleDoc;
    const t = totals.get(sale.uid);
    if (t) applySaleToTotals(t, sale);
  }
  for (const snap of collectionsSnaps) {
    snap.forEach((doc) => {
      const collection = doc.data() as CollectionDoc;
      const t = totals.get(collection.uid);
      if (t) t.collectionTotal += collection.amountCollected ?? 0;
    });
  }

  return totals;
}

export async function getSalesTotalsForUid(uid: string): Promise<SalesTotals> {
  const totals = await getSalesTotalsForUids([uid]);
  return totals.get(uid) ?? emptySalesTotals();
}

function toSaleEntry(doc: QueryDocumentSnapshot<DocumentData>): SaleEntry {
  const data = doc.data() as SaleDoc;
  const date = data.date as unknown as { toDate: () => Date };
  return {
    id: doc.id,
    uid: data.uid,
    category: data.category,
    subCategory: data.subCategory,
    amount: data.amount,
    count: data.count,
    date: date.toDate().toISOString(),
  };
}

/**
 * The daie's own Perancangan cases typed into the app (newest first, last
 * 24 months) — the "for which case" choices when recording a payment.
 */
export async function getOwnCasesForUid(uid: string): Promise<CaseOption[]> {
  const snap = await adminDb.collection("sales").where("uid", "==", uid).where("category", "==", "perancangan").get();
  const since = new Date();
  since.setMonth(since.getMonth() - 24);
  return snap.docs
    .filter((d) => !IMPORT_SOURCES.has(d.get("source")))
    .map((d) => ({ d, date: (d.get("date") as { toDate: () => Date }).toDate() }))
    .filter(({ date }) => date >= since)
    .sort((a, b) => b.date.getTime() - a.date.getTime())
    .slice(0, 100)
    .map(({ d, date }) => {
      const products = (d.get("products") as string[] | undefined) ?? [];
      const parts = [date.toLocaleDateString("en-MY", { day: "numeric", month: "short", year: "numeric" }), formatRM(d.get("amount") ?? 0).replace(/\.00$/, "")];
      if (products.length) parts.push(products.join(", "));
      return { id: d.id, label: parts.join(" · "), prospectId: (d.get("prospectId") as string | null | undefined) ?? null };
    });
}

/** One entry the daie typed into the app, newest first — My Sales "Recent entries". */
export interface RecentEntry {
  id: string;
  kind: "sale" | "payment";
  /** e.g. "Perancangan · Hibah", "Wasitah · Berlian", "Payment received". */
  label: string;
  /** "RM 5,000.00" or "2 kes". */
  value: string;
  /** ISO date of the case/payment. */
  date: string;
  /** Perancangan the monthly sheet import has since replaced (counted once, from the sheet). */
  replaced: boolean;
}

const SUB_LABELS: Record<string, string> = { wasiat: "Wasiat", hibah: "Hibah", berlian: "Berlian", mutiara: "Mutiara", intan: "Intan", khairat_silver: "Khairat Pusaka Silver", khairat_gold: "Khairat Pusaka Gold", besar: "Besar", kecil: "Kecil" };

/**
 * The daie's own last `limit` app entries (sales and payments), by when they
 * were keyed in. Sheet-imported figures are left out — this is for checking
 * that what you just recorded went in.
 */
export async function getRecentEntriesForUid(uid: string, limit = 10): Promise<RecentEntry[]> {
  const [salesSnap, collectionsSnap] = await Promise.all([
    adminDb.collection("sales").where("uid", "==", uid).get(),
    adminDb.collection("collections").where("uid", "==", uid).get(),
  ]);
  const kept = new Set(withoutSupersededSales(salesSnap.docs).map((d) => d.id));
  const createdMs = (d: QueryDocumentSnapshot<DocumentData>) => (d.get("createdAt") as { toMillis?: () => number } | undefined)?.toMillis?.() ?? 0;
  const iso = (d: QueryDocumentSnapshot<DocumentData>) => (d.get("date") as { toDate: () => Date }).toDate().toISOString();
  const rows: Array<RecentEntry & { at: number }> = [];
  for (const d of salesSnap.docs) {
    if (IMPORT_SOURCES.has(d.get("source"))) continue;
    const cat = d.get("category") as string;
    const products = (d.get("products") as string[] | undefined) ?? [];
    const sub = products.length ? products.join(", ") : (SUB_LABELS[d.get("subCategory") as string] ?? null);
    const base = cat === "perancangan" ? "Perancangan" : cat === "pengurusan" ? "Wasitah" : "Kes Pusaka";
    rows.push({
      id: d.id,
      kind: "sale",
      label: sub ? `${base} · ${sub}` : base,
      value: cat === "pengurusan" ? `${d.get("count") ?? 0} kes` : formatRM(d.get("amount") ?? 0),
      date: iso(d),
      replaced: !kept.has(d.id),
      at: createdMs(d),
    });
  }
  for (const d of collectionsSnap.docs) {
    const note = d.get("note") as string | null | undefined;
    const label = d.get("kind") === "deposit" ? "Deposit paid" : "Payment received";
    rows.push({ id: d.id, kind: "payment", label: note && note !== "Deposit" ? `${label} · ${note}` : label, value: formatRM(d.get("amountCollected") ?? 0), date: iso(d), replaced: false, at: createdMs(d) });
  }
  rows.sort((a, b) => b.at - a.at || b.date.localeCompare(a.date));
  return rows.slice(0, limit).map((r) => ({ id: r.id, kind: r.kind, label: r.label, value: r.value, date: r.date, replaced: r.replaced }));
}

/**
 * Every individual sale entry for one or more daie — for month-by-month breakdowns, "biggest case," and ranking views that a single aggregated total can't answer.
 * Leaves out app entries the sheet has replaced (see withoutSupersededSales) unless `includeSuperseded` — e.g. the Clients list, which shows every case recorded.
 */
export async function getSaleEntriesForUids(uids: string[], { includeSuperseded = false } = {}): Promise<SaleEntry[]> {
  if (uids.length === 0) return [];
  // Firestore "in" queries cap at 30 values — chunk for large teams (KDE
  // downlines can run into the hundreds).
  const chunks: string[][] = [];
  for (let i = 0; i < uids.length; i += 30) chunks.push(uids.slice(i, i + 30));

  const results = await Promise.all(
    chunks.map((chunk) => adminDb.collection("sales").where("uid", "in", chunk).get()),
  );
  const docs = results.flatMap((snap) => snap.docs);
  return (includeSuperseded ? docs : withoutSupersededSales(docs)).map(toSaleEntry);
}

function toCollectionEntry(doc: QueryDocumentSnapshot<DocumentData>): CollectionEntry {
  const data = doc.data() as CollectionDoc;
  const date = data.date as unknown as { toDate: () => Date };
  return {
    id: doc.id,
    uid: data.uid,
    amountCollected: data.amountCollected ?? 0,
    date: date.toDate().toISOString(),
    prospectId: data.prospectId ?? null,
  };
}

/** Every individual collection (payment) entry for one daie — for month-scoped totals (e.g. the printable report card), which the aggregated getSalesTotalsForUid can't answer. */
export async function getCollectionEntriesForUid(uid: string): Promise<CollectionEntry[]> {
  const snap = await adminDb.collection("collections").where("uid", "==", uid).get();
  return snap.docs.map(toCollectionEntry);
}

/** Same as getCollectionEntriesForUid but batched across many daie in one shot (see getSaleEntriesForUids) — for team-wide reports. */
export async function getCollectionEntriesForUids(uids: string[]): Promise<CollectionEntry[]> {
  if (uids.length === 0) return [];
  const chunks: string[][] = [];
  for (let i = 0; i < uids.length; i += 30) chunks.push(uids.slice(i, i + 30));

  const results = await Promise.all(
    chunks.map((chunk) => adminDb.collection("collections").where("uid", "in", chunk).get()),
  );
  return results.flatMap((snap) => snap.docs.map(toCollectionEntry));
}

export function sumTotals(list: SalesTotals[]): SalesTotals {
  return list.reduce(
    (acc, t) => ({
      perancangan: acc.perancangan + t.perancangan,
      perancanganWasiat: acc.perancanganWasiat + t.perancanganWasiat,
      perancanganHibah: acc.perancanganHibah + t.perancanganHibah,
      pengurusanBerlian: acc.pengurusanBerlian + t.pengurusanBerlian,
      pengurusanMutiara: acc.pengurusanMutiara + t.pengurusanMutiara,
      pengurusanTotal: acc.pengurusanTotal + t.pengurusanTotal,
      pengurusanByPackage: mergeCounts(acc.pengurusanByPackage, t.pengurusanByPackage),
      kesPusakaBesar: acc.kesPusakaBesar + t.kesPusakaBesar,
      kesPusakaKecil: acc.kesPusakaKecil + t.kesPusakaKecil,
      collectionTotal: acc.collectionTotal + t.collectionTotal,
    }),
    emptySalesTotals(),
  );
}

function mergeCounts(a: Partial<Record<string, number>>, b: Partial<Record<string, number>>): Partial<Record<string, number>> {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = (out[k] ?? 0) + (v ?? 0);
  return out;
}

/** Wasitah cases per package in a list of sale entries (all packages; "other" when none set). */
function wasitahByPackage(entries: SaleEntry[]): Partial<Record<string, number>> {
  const out: Partial<Record<string, number>> = {};
  for (const e of entries) if (e.category === "pengurusan") out[e.subCategory ?? "other"] = (out[e.subCategory ?? "other"] ?? 0) + (e.count ?? 0);
  return out;
}

/** One unit's production in one month — see getGroupSalesByMonth. */
export interface UnitMonthSales {
  monthKey: MonthKey;
  unitId: string;
  /** RM */
  perancangan: number;
  /** Al Wasitah cases, every package */
  pengurusan: number;
  /** RM (Besar + Kecil) */
  pusaka: number;
}

const UNIT_SALES_CACHE_MS = 5 * 60 * 1000;

/** One sale with the unit it counts toward (see loadSalesWithUnit). */
interface UnitSale extends SaleEntry {
  unitId: string;
}
interface CollectionWithUnit {
  uid: string;
  unitId: string;
  amountCollected: number;
}
let unitSalesCache: { at: number; sales: UnitSale[]; collections: CollectionWithUnit[] } | null = null;

/**
 * Every sale and collection in the group, each tagged with the unit it counts
 * toward. A sale counts toward the unit its daie belonged to WHEN IT
 * HAPPENED (sales/{id}.unitId — the Konvensyen sheet tab for imported sales,
 * stamped at entry by functions/sales.js for app entries), so a daie who was
 * under Kausar Wealth before Kausar Nusrah/Intisar split off keeps those
 * earlier sales in Kausar Wealth's totals, matching the sheet. Sales without
 * a stamp (and collections, which have none) fall back to the daie's unit
 * today. Personal and lineage totals are unaffected — this only drives
 * unit-level figures.
 *
 * Kept in memory for a few minutes (the page server keeps one warm instance —
 * see scripts/ensure-min-instances.mjs) instead of re-reading on every load.
 */
async function loadSalesWithUnit(): Promise<{ sales: UnitSale[]; collections: CollectionWithUnit[] }> {
  if (unitSalesCache && Date.now() - unitSalesCache.at < UNIT_SALES_CACHE_MS) return unitSalesCache;
  const [salesSnap, collectionsSnap, usersSnap] = await Promise.all([
    adminDb.collection("sales").select("uid", "unitId", "category", "subCategory", "amount", "count", "date", "source", "sourceMonth").get(),
    adminDb.collection("collections").select("uid", "amountCollected").get(),
    adminDb.collection("users").select("unitId").get(),
  ]);
  const unitByUid = new Map(usersSnap.docs.map((d) => [d.id, d.get("unitId") as string]));
  const sales: UnitSale[] = [];
  for (const doc of withoutSupersededSales(salesSnap.docs)) {
    const data = doc.data() as SaleDoc;
    const unitId = data.unitId ?? unitByUid.get(data.uid);
    if (!unitId) continue;
    sales.push({ ...toSaleEntry(doc), unitId });
  }
  const collections: CollectionWithUnit[] = [];
  collectionsSnap.forEach((doc) => {
    const data = doc.data() as CollectionDoc;
    const unitId = unitByUid.get(data.uid);
    if (unitId) collections.push({ uid: data.uid, unitId, amountCollected: data.amountCollected ?? 0 });
  });
  unitSalesCache = { at: Date.now(), sales, collections };
  return unitSalesCache;
}

/**
 * Whole-Kausar-Group production by month × unit since `fromMonth`, for the
 * Group Admin / KDE dashboard on Home and the Overall unit tables.
 */
export async function getGroupSalesByMonth(fromMonth: MonthKey): Promise<UnitMonthSales[]> {
  const { sales } = await loadSalesWithUnit();
  const byKey = new Map<string, UnitMonthSales>();
  for (const sale of sales) {
    const monthKey = sale.date.slice(0, 7);
    if (monthKey < fromMonth) continue;
    const key = `${monthKey}|${sale.unitId}`;
    const row = byKey.get(key) ?? { monthKey, unitId: sale.unitId, perancangan: 0, pengurusan: 0, pusaka: 0 };
    if (sale.category === "perancangan") row.perancangan += sale.amount ?? 0;
    else if (sale.category === "pengurusan") row.pengurusan += sale.count ?? 0;
    else if (sale.category === "kesPusaka") row.pusaka += sale.amount ?? 0;
    byKey.set(key, row);
  }
  return [...byKey.values()];
}

/**
 * Raw inputs for Reports → Analytics (see lib/group-analytics.ts): every
 * Perancangan sale with its unit-at-the-time, and every daie (staff
 * excluded) with their unit today, licence date and whether their contract
 * is active. Whole group — callers filter by unit.
 */
export async function getAnalyticsInput(): Promise<{ sales: AnalyticsSale[]; members: AnalyticsMember[] }> {
  const [{ sales }, usersSnap] = await Promise.all([
    loadSalesWithUnit(),
    adminDb.collection("users").select("unitId", "dateLicensed", "dateExpiry", "dateJoined", "sheetStatus", "subscriptionStatus", "rank", "isStaff", "fyHistory").get(),
  ]);
  const members: AnalyticsMember[] = [];
  for (const doc of usersSnap.docs) {
    const d = doc.data();
    if (d.isStaff || !d.unitId) continue;
    members.push({
      uid: doc.id,
      unitId: d.unitId,
      // Recruit date: the sheet's join month where synced, else the licence date.
      dateJoined: d.dateJoined ?? d.dateLicensed ?? null,
      active: isActiveStatus({ subscriptionStatus: d.subscriptionStatus, sheetStatus: d.sheetStatus ?? null, dateLicensed: d.dateLicensed ?? null, dateExpiry: d.dateExpiry ?? null, rank: d.rank }),
      sheetStatus: d.sheetStatus ?? null,
      prevFy: prevFyPerancangan(d),
    });
  }
  return {
    sales: sales
      .filter((s) => s.category === "perancangan" && (s.amount ?? 0) > 0)
      .map((s) => ({ uid: s.uid, unitId: s.unitId, monthKey: s.date.slice(0, 7), amount: s.amount ?? 0 })),
    members,
  };
}

/** Career-to-date totals per unit, by when each sale happened (see loadSalesWithUnit). */
export async function getUnitSalesTotals(): Promise<Map<string, SalesTotals>> {
  const { sales, collections } = await loadSalesWithUnit();
  const totals = new Map<string, SalesTotals>();
  const get = (unitId: string) => {
    if (!totals.has(unitId)) totals.set(unitId, emptySalesTotals());
    return totals.get(unitId)!;
  };
  for (const sale of sales) applySaleToTotals(get(sale.unitId), sale as unknown as SaleDoc);
  for (const c of collections) get(c.unitId).collectionTotal += c.amountCollected;
  return totals;
}

/** Every sale entry that counts toward one unit (by when it happened) — for a unit's month-by-month production report. */
export async function getSaleEntriesForUnit(unitId: string): Promise<SaleEntry[]> {
  const { sales } = await loadSalesWithUnit();
  return sales.filter((s) => s.unitId === unitId).map(({ unitId: _unitId, ...entry }) => entry);
}

/** Minimal, client-safe daie card for pickers (e.g. JFW partner search). */
export interface DaieDirectoryEntry {
  uid: string;
  name: string;
  daieId: string;
  rank: string;
  unitId: string;
}
let directoryCache: { at: number; entries: DaieDirectoryEntry[] } | null = null;

/**
 * Every real daie in the group (no staff, no record-only profiles), kept in
 * memory for a few minutes — backs the JFW partner search, where a partner
 * can be anyone in any unit, not just the daie's own line.
 */
export async function getDaieDirectory(): Promise<DaieDirectoryEntry[]> {
  if (directoryCache && Date.now() - directoryCache.at < UNIT_SALES_CACHE_MS) return directoryCache.entries;
  const snap = await adminDb.collection("users").select("name", "daieId", "rank", "unitId", "isStaff", "recordOnly").get();
  const entries = snap.docs
    .filter((d) => d.get("isStaff") !== true && d.get("recordOnly") !== true)
    .map((d) => ({ uid: d.id, name: String(d.get("name") ?? ""), daieId: String(d.get("daieId") ?? ""), rank: String(d.get("rank") ?? ""), unitId: String(d.get("unitId") ?? "") }));
  directoryCache = { at: Date.now(), entries };
  return entries;
}

export interface SalesSummary {
  personalTotals: SalesTotals;
  groupTotals: SalesTotals | null;
  groupStatusCounts: { active: number; expired: number } | null;
}

/**
 * Personal totals + "My Total Group Production" (personal + their group —
 * see splitOwnGroup: a KDE's whole downline, a DPM's/DM's stops at the next
 * DPM) in one shot — used by Sales & Collection, the report card and
 * elsewhere so the personal-vs-group split stays identical everywhere
 * rather than being recomputed slightly differently per page.
 */
export async function getSalesSummary(user: CurrentUser): Promise<SalesSummary> {
  return getSalesSummaryFor(user, splitOwnGroup(user, await getDownline(user)).own);
}

/** Sales + collection totals from already-loaded entries. */
function totalsFromEntries(sales: SaleEntry[], collections: CollectionEntry[]): SalesTotals {
  const totals = emptySalesTotals();
  for (const e of sales) applySaleToTotals(totals, e);
  for (const c of collections) totals.collectionTotal += c.amountCollected;
  return totals;
}

/**
 * getSalesSummary over an explicit member list — e.g. a KDE's whole unit (see
 * getScopeMembers) instead of their personal lineage. Members carrying a
 * groupWindow (splitOwnGroup) count only in those months, and a promoted
 * DPM's own production only from their promotion month.
 */
export async function getSalesSummaryFor(user: CurrentUser, downline: CurrentUser[], includeSelfInGroup = true): Promise<SalesSummary> {
  const uids = [user.uid, ...downline.map((m) => m.uid)];
  const [sales, collections] = await Promise.all([getSaleEntriesForUids(uids), getCollectionEntriesForUids(uids)]);
  const personalTotals = totalsFromEntries(
    sales.filter((e) => e.uid === user.uid),
    collections.filter((c) => c.uid === user.uid),
  );

  if (downline.length === 0) {
    return { personalTotals, groupTotals: null, groupStatusCounts: null };
  }

  const groupTotals = totalsFromEntries(
    countedInGroup(sales, user, downline, includeSelfInGroup),
    countedInGroup(collections, user, downline, includeSelfInGroup),
  );
  const groupStatusCounts = {
    active: downline.filter(isActiveStatus).length,
    expired: downline.filter((m) => !isActiveStatus(m)).length,
  };
  return { personalTotals, groupTotals, groupStatusCounts };
}

export async function getTeamWithTotals(user: CurrentUser): Promise<TeamMember[]> {
  return getTeamWithTotalsFor(await getDownline(user));
}

/** getTeamWithTotals over an explicit member list (see getScopeMembers). */
export async function getTeamWithTotalsFor(downline: CurrentUser[]): Promise<TeamMember[]> {
  const totalsByUid = await getSalesTotalsForUids(downline.map((m) => m.uid));
  return downline.map((member) => {
    const t = totalsByUid.get(member.uid) ?? emptySalesTotals();
    return {
      ...member,
      salesTotal: t.perancangan,
      collectionTotal: t.collectionTotal,
      wasitahTotal: t.pengurusanTotal,
      pusakaTotal: t.kesPusakaBesar + t.kesPusakaKecil,
    };
  });
}

function toBulletinEntry(doc: QueryDocumentSnapshot<DocumentData>): BulletinEntry {
  const data = doc.data() as BulletinDoc;
  const publishAt = data.publishAt as { toDate?: () => Date } | null;
  return {
    id: doc.id,
    title: data.title,
    body: data.body,
    imageUrl: data.imageUrl ?? null,
    attachmentUrl: data.attachmentUrl ?? null,
    attachmentName: data.attachmentName ?? null,
    publishAt: (publishAt?.toDate ? publishAt.toDate() : new Date()).toISOString(),
  };
}

export async function getRecentBulletins(max = 3): Promise<BulletinEntry[]> {
  const snap = await adminDb.collection("bulletins").orderBy("publishAt", "desc").limit(max).get();
  return snap.docs.map(toBulletinEntry);
}

export async function getAllBulletins(): Promise<BulletinEntry[]> {
  const snap = await adminDb.collection("bulletins").orderBy("publishAt", "desc").get();
  return snap.docs.map(toBulletinEntry);
}

function toMarketingEntry(doc: QueryDocumentSnapshot<DocumentData>): MarketingEntry {
  const data = doc.data() as MarketingDoc;
  const createdAt = data.createdAt as { toDate?: () => Date } | null;
  return {
    id: doc.id,
    title: data.title,
    category: data.category,
    kind: data.kind,
    caption: data.caption ?? null,
    fileUrl: data.fileUrl ?? null,
    fileName: data.fileName ?? null,
    videoUrl: data.videoUrl ?? null,
    createdAt: (createdAt?.toDate ? createdAt.toDate() : new Date()).toISOString(),
  };
}

/** Every Marketing Kit item, newest first. */
export async function getMarketingMaterials(): Promise<MarketingEntry[]> {
  const snap = await adminDb.collection("marketing").orderBy("createdAt", "desc").get();
  return snap.docs.map(toMarketingEntry);
}

export async function getMarketingMaterial(id: string): Promise<MarketingEntry | null> {
  const doc = await adminDb.collection("marketing").doc(id).get();
  return doc.exists ? toMarketingEntry(doc as QueryDocumentSnapshot<DocumentData>) : null;
}

export async function getThisMonthBulletinCount(): Promise<number> {
  const now = new Date();
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const snap = await adminDb.collection("bulletins").where("publishAt", ">=", startOfMonth).get();
  return snap.size;
}

export async function getAllUsers(): Promise<CurrentUser[]> {
  const snap = await adminDb.collection("users").orderBy("daieId").get();
  return snap.docs.map(toCurrentUser);
}

/**
 * Built explicitly (not via `...doc.data()`) for the same reason as
 * toCurrentUser/toSaleEntry — `createdAt` is a Firestore Timestamp class
 * instance, which crashes when passed from this Server Component data
 * fetch into EditContestDialog (a Client Component).
 */
export async function getContests(): Promise<Array<ContestDoc & { id: string }>> {
  const snap = await adminDb.collection("contests").orderBy("endDate", "asc").get();
  return snap.docs.map((doc) => {
    const data = doc.data();
    return {
      id: doc.id,
      section: data.section,
      title: data.title,
      posterUrl: data.posterUrl ?? null,
      requirements: data.requirements,
      startDate: data.startDate,
      endDate: data.endDate,
      targets: data.targets ?? [],
      rewardDescription: data.rewardDescription,
      createdBy: data.createdBy,
      createdAt: data.createdAt?.toDate?.().toISOString() ?? null,
    };
  });
}

/** Every self-reported progress doc for a set of uids — chunked the same way as getSaleEntriesForUids for Firestore's 30-value "in" cap. */
export async function getContestProgressForUids(uids: string[]): Promise<ContestProgressDoc[]> {
  if (uids.length === 0) return [];
  const chunks: string[][] = [];
  for (let i = 0; i < uids.length; i += 30) chunks.push(uids.slice(i, i + 30));

  const results = await Promise.all(
    chunks.map((chunk) => adminDb.collection("contestProgress").where("uid", "in", chunk).get()),
  );
  return results.flatMap((snap) => snap.docs.map((doc) => doc.data() as ContestProgressDoc));
}

export async function getGoal(uid: string): Promise<GoalDoc | null> {
  const doc = await adminDb.collection("goals").doc(uid).get();
  return doc.exists ? (doc.data() as GoalDoc) : null;
}

export async function getAchievementsForUid(uid: string): Promise<Array<AchievementDoc & { id: string }>> {
  const snap = await adminDb.collection("achievements").where("uid", "==", uid).orderBy("dateAwarded", "desc").get();
  return snap.docs.map((doc) => ({ id: doc.id, ...(doc.data() as AchievementDoc) }));
}

// --- PIPPPAS pipeline (Activities) ------------------------------------------

export interface ProspectWithId extends Omit<ProspectDoc, "createdAt" | "updatedAt"> {
  id: string;
  createdAt: string;
  updatedAt: string;
}

function toProspect(doc: QueryDocumentSnapshot<DocumentData>): ProspectWithId {
  const data = doc.data();
  return {
    id: doc.id,
    uid: data.uid,
    name: data.name,
    phone: data.phone ?? null,
    details: data.details ?? null,
    source: data.source,
    stage: data.stage,
    status: data.status,
    nextFollowUpDate: data.nextFollowUpDate ?? null,
    nextFollowUpTime: data.nextFollowUpTime ?? null,
    linkedSaleId: data.linkedSaleId ?? null,
    createdAt: data.createdAt?.toDate?.().toISOString() ?? null,
    updatedAt: data.updatedAt?.toDate?.().toISOString() ?? null,
    age: data.age ?? null,
    birthdate: data.birthdate ?? null,
    email: data.email ?? null,
    profession: data.profession ?? null,
    professionOther: data.professionOther ?? null,
    governmentTahap: data.governmentTahap ?? null,
    organizationName: data.organizationName ?? null,
    incomeBracket: data.incomeBracket ?? null,
    importantDate: data.importantDate ?? null,
    importantDateLabel: data.importantDateLabel ?? null,
    faraidNotes: data.faraidNotes ?? null,
  };
}

export async function getProspectsForUid(uid: string): Promise<ProspectWithId[]> {
  const snap = await adminDb.collection("prospects").where("uid", "==", uid).get();
  return snap.docs.map(toProspect);
}

function toProspectUpdateEntry(prospectId: string, doc: QueryDocumentSnapshot<DocumentData>): ProspectUpdateEntry {
  const data = doc.data() as ProspectUpdateDoc;
  const createdAt = data.createdAt as unknown as { toDate: () => Date };
  return {
    id: doc.id,
    prospectId,
    uid: data.uid,
    stage: data.stage,
    note: data.note,
    nextFollowUpDate: data.nextFollowUpDate ?? null,
    nextFollowUpTime: data.nextFollowUpTime ?? null,
    createdAt: createdAt.toDate().toISOString(),
  };
}

/** Full stage-by-stage history for one prospect, oldest first. */
export async function getUpdatesForProspect(prospectId: string): Promise<ProspectUpdateEntry[]> {
  const snap = await adminDb
    .collection("prospects")
    .doc(prospectId)
    .collection("updates")
    .orderBy("createdAt", "asc")
    .get();
  return snap.docs.map((doc) => toProspectUpdateEntry(prospectId, doc));
}

/**
 * The earliest "reached Present stage" date for each of this daie's
 * prospects (one ISO date per distinct prospect) — used to score the
 * traffic-light presentation count ("first time a prospect reached
 * Present"). A collectionGroup query across every prospect's `updates`
 * subcollection, filtered by the denormalized `uid` field rather than a
 * per-prospect get() — see ProspectUpdateDoc in lib/types.ts.
 */
export async function getPresentStageFirstDatesForUid(uid: string): Promise<string[]> {
  const byUid = await getPresentStageFirstDatesForUids([uid]);
  return byUid.get(uid) ?? [];
}

/** Batched version of getPresentStageFirstDatesForUid — one collectionGroup query per 30 uids instead of one per person. */
export async function getPresentStageFirstDatesForUids(uids: string[]): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  if (uids.length === 0) return result;
  for (const uid of uids) result.set(uid, []);

  const chunks: string[][] = [];
  for (let i = 0; i < uids.length; i += 30) chunks.push(uids.slice(i, i + 30));

  const snaps = await Promise.all(
    chunks.map((chunk) =>
      adminDb.collectionGroup("updates").where("uid", "in", chunk).where("stage", "==", "present").orderBy("createdAt", "asc").get(),
    ),
  );

  const firstByUidAndProspect = new Map<string, Map<string, string>>();
  for (const snap of snaps) {
    snap.docs.forEach((doc) => {
      const data = doc.data();
      const uid = data.uid as string;
      const prospectId = doc.ref.parent.parent!.id;
      const byProspect = firstByUidAndProspect.get(uid) ?? new Map<string, string>();
      // The date the daie logged it happened (update.date), else when it was saved.
      const when = typeof data.date === "string" ? data.date : (data.createdAt as { toDate: () => Date }).toDate().toISOString();
      const prev = byProspect.get(prospectId);
      if (!prev || when < prev) byProspect.set(prospectId, when);
      firstByUidAndProspect.set(uid, byProspect);
    });
  }
  for (const [uid, byProspect] of firstByUidAndProspect) {
    result.set(uid, [...byProspect.values()]);
  }
  return result;
}

function toActivityEntry(doc: QueryDocumentSnapshot<DocumentData>): ActivityEntry {
  const data = doc.data() as ActivityDoc;
  return {
    id: doc.id,
    uid: data.uid,
    type: data.type,
    reachCount: data.reachCount ?? 0,
    note: data.note ?? null,
    date: data.date,
  };
}

/** Every logged activity for one daie (all-time — callers filter by month via lib/scoring.ts). */
export async function getActivitiesForUid(uid: string): Promise<ActivityEntry[]> {
  const snap = await adminDb.collection("activities").where("uid", "==", uid).get();
  return snap.docs.map(toActivityEntry);
}

/** Batched version of getActivitiesForUid — one query per 30 uids instead of one per person. */
export async function getActivitiesForUids(uids: string[]): Promise<Map<string, ActivityEntry[]>> {
  const result = new Map<string, ActivityEntry[]>();
  if (uids.length === 0) return result;
  for (const uid of uids) result.set(uid, []);

  const chunks: string[][] = [];
  for (let i = 0; i < uids.length; i += 30) chunks.push(uids.slice(i, i + 30));

  const snaps = await Promise.all(chunks.map((chunk) => adminDb.collection("activities").where("uid", "in", chunk).get()));
  for (const snap of snaps) {
    snap.docs.forEach((doc) => {
      const entry = toActivityEntry(doc);
      result.get(entry.uid)?.push(entry);
    });
  }
  return result;
}

/** Everything computeMonthlyScore needs for one daie, fetched and combined in one call. */
export async function getMonthlyScoreForUid(uid: string, monthKey: MonthKey): Promise<MonthlyScore> {
  const byUid = await getMonthlyScoresForUids([uid], monthKey);
  return byUid.get(uid)!;
}

/**
 * Batched version of getMonthlyScoreForUid — used by Reports and the
 * printable Team Report, both of which need this per member of a downline
 * that can run into the hundreds. Each of the 3 underlying data sources
 * (activities, present-stage dates, sale entries) is fetched once per 30
 * uids instead of once per person, then computeMonthlyScore (a pure
 * function) runs per uid against the already-fetched slice — no extra
 * database round-trips beyond the initial batch.
 */
export async function getMonthlyScoresForUids(uids: string[], monthKey: MonthKey): Promise<Map<string, MonthlyScore>> {
  const [activitiesByUid, presentDatesByUid, saleEntries] = await Promise.all([
    getActivitiesForUids(uids),
    getPresentStageFirstDatesForUids(uids),
    getSaleEntriesForUids(uids),
  ]);
  const salesByUid = new Map<string, SaleEntry[]>();
  for (const uid of uids) salesByUid.set(uid, []);
  for (const entry of saleEntries) salesByUid.get(entry.uid)?.push(entry);

  const result = new Map<string, MonthlyScore>();
  for (const uid of uids) {
    result.set(
      uid,
      computeMonthlyScore(monthKey, activitiesByUid.get(uid) ?? [], presentDatesByUid.get(uid) ?? [], salesByUid.get(uid) ?? []),
    );
  }
  return result;
}

// --- DM → DPM promotion-quota tracker ---------------------------------------

export async function getWasitahSubscription(uid: string): Promise<{ active: boolean; since: string | null }> {
  const doc = await adminDb.collection("wasitahSubscription").doc(uid).get();
  if (!doc.exists) return { active: false, since: null };
  const data = doc.data() as WasitahSubscriptionDoc;
  return { active: data.active === true, since: data.since ?? null };
}

/** DM daie this uid directly recruited (uplineId === uid) — the "5 DM dilantik" pool, not the whole downline. */
async function getDirectDmRecruits(uid: string): Promise<CurrentUser[]> {
  const snap = await adminDb.collection("users").where("uplineId", "==", uid).where("rank", "==", "DM").get();
  return snap.docs.map(toCurrentUser);
}

/**
 * Full DM→DPM promotion status for one daie, as of today. Fetches this
 * daie's own sales totals + Al Wasitah subscription, then the same for every
 * DM they directly recruited (small N — bounded by the 5-DM quota itself,
 * not a whole downline scan), and hands it all to the pure calculator in
 * lib/promotion.ts.
 */
export async function getDpmPromotionStatusForUid(user: CurrentUser): Promise<DpmPromotionStatus> {
  const asOfIso = new Date().toISOString().slice(0, 10);
  const [totals, selfWasitah, recruits] = await Promise.all([
    getSalesTotalsForUid(user.uid),
    getWasitahSubscription(user.uid),
    getDirectDmRecruits(user.uid),
  ]);

  const recruitInputs: RecruitInput[] = await Promise.all(
    recruits.map(async (r): Promise<RecruitInput> => {
      const [recruitTotals, recruitWasitah] = await Promise.all([getSalesTotalsForUid(r.uid), getWasitahSubscription(r.uid)]);
      return {
        uid: r.uid,
        name: r.name,
        perancangan: recruitTotals.perancangan,
        wasitahActive: recruitWasitah.active,
        wasitahSince: recruitWasitah.since,
      };
    }),
  );

  return computeDpmPromotionStatus({
    asOfIso,
    alWasitahKes: totals.pengurusanTotal,
    perancangan: totals.perancangan,
    dateLicensed: user.dateLicensed,
    selfWasitahActive: selfWasitah.active,
    recruits: recruitInputs,
  });
}

// --- Printable Team Report (traffic light / sales by category / convention qualifiers) ------

export interface TeamReportRow {
  uid: string;
  name: string;
  daieId: string;
  rank: CurrentUser["rank"];
  unitId: string;
  score: MonthlyScore;
  sales: SalesTotals;
  konvensyen: KonvensyenCriterion[];
  konvensyenQualified: boolean;
  /** Perancangan for the year-on-year view: FY24/25 total and FY25/26 completed-months YTD (see lib/yoy.ts). */
  yoy: { prev: number; ytd: number };
  /** Production in the report's period, for the Producers view. Wasitah is a case count; the rest RM. */
  periodSales: { perancangan: number; wasitah: number; wasitahByPackage: Partial<Record<string, number>>; pusaka: number };
  /** Current perunding (isActiveStatus) — the denominator for "x of y produced". */
  active: boolean;
}

/** A DPM group below the Team Report's owner: shown for information, not counted in their group (see splitOwnGroup). */
export interface DpmGroupSummary {
  uid: string;
  name: string;
  daieId: string;
  unitId: string;
  /** The DPM plus everyone in their group. */
  people: number;
  /** Production in the report's period (DPM + their whole team). Wasitah is a case count; the rest RM. */
  perancangan: number;
  wasitah: number;
  pusaka: number;
}

/**
 * One row per member of the viewer's group, with everything the printable
 * Team Report needs across all its views. Group admins' `getDownline`
 * already returns everyone across all 5 units; a KDE gets their whole
 * lineage; a DPM or DM gets their own group, which stops at the next DPM
 * down each line (splitOwnGroup) — those DPM groups come back separately in
 * `dpmGroups`, totalled per DPM.
 *
 * Sales/collection entries are fetched once in two BATCHED queries for the
 * whole team (bounded by getSaleEntriesForUids' chunking, not one query per
 * member) since a group admin's downline can run into the hundreds. Monthly
 * scores still cost one getMonthlyScoreForUid per member — same as the
 * existing Reports page already pays — since that itself composes 3
 * different per-uid queries and isn't easily batched further.
 */
export async function getTeamReportRows(user: CurrentUser, period: Period): Promise<{ rows: TeamReportRow[]; dpmGroups: DpmGroupSummary[] }> {
  // The traffic light is monthly: over a range it scores the period's last month.
  const monthKey: MonthKey = period.to;
  const { own: downline, dpmGroups: groups } = splitOwnGroup(user, await getDownline(user));
  if (downline.length === 0 && groups.length === 0) return { rows: [], dpmGroups: [] };

  const uids = downline.map((m) => m.uid);
  const groupUids = groups.flatMap((g) => [g.leader.uid, ...g.members.map((m) => m.uid)]);
  const [saleEntries, collectionEntries, scoresByUid, groupEntries] = await Promise.all([
    getSaleEntriesForUids(uids),
    getCollectionEntriesForUids(uids),
    getMonthlyScoresForUids(uids, monthKey),
    groupUids.length ? getSaleEntriesForUids(groupUids) : Promise.resolve([] as SaleEntry[]),
  ]);

  const groupInPeriod = groupEntries.filter((e) => inPeriod(e.date, period));
  const dpmGroups: DpmGroupSummary[] = groups
    .map((g) => {
      const members = new Set([g.leader.uid, ...g.members.map((m) => m.uid)]);
      // A DPM promoted this FY: their group's figures from the promotion month.
      const mine = groupInPeriod.filter((e) => members.has(e.uid) && inGroupWindow(e.date, g.from ? { from: g.from, before: null } : null));
      const total = (cat: string, field: "amount" | "count") => mine.filter((e) => e.category === cat).reduce((t, e) => t + (e[field] ?? 0), 0);
      return {
        uid: g.leader.uid,
        name: g.leader.name,
        daieId: g.leader.daieId,
        unitId: g.leader.unitId,
        people: members.size,
        perancangan: total("perancangan", "amount"),
        wasitah: total("pengurusan", "count"),
        pusaka: total("kesPusaka", "amount"),
      };
    })
    .sort((a, b) => b.perancangan - a.perancangan || a.name.localeCompare(b.name));

  const salesByUid = new Map<string, SaleEntry[]>();
  for (const e of saleEntries) {
    const list = salesByUid.get(e.uid) ?? [];
    list.push(e);
    salesByUid.set(e.uid, list);
  }
  const collectedByUid = new Map<string, number>();
  const windowOf = new Map(downline.map((m) => [m.uid, m.groupWindow]));
  for (const c of collectionEntries) if (inGroupWindow(c.date, windowOf.get(c.uid))) collectedByUid.set(c.uid, (collectedByUid.get(c.uid) ?? 0) + c.amountCollected);
  const window = yoyWindow(malaysiaToday());

  const rows = downline.map((member) => {
    // Konvensyen awards are personal (all of the FY); the rest is what the
    // member brought to this group (their groupWindow, if promoted later).
    const allEntries = salesByUid.get(member.uid) ?? [];
    const entries = allEntries.filter((e) => inGroupWindow(e.date, member.groupWindow));
    const sales: SalesTotals = {
      perancangan: entries.filter((e) => e.category === "perancangan").reduce((s, e) => s + (e.amount ?? 0), 0),
      perancanganWasiat: entries.filter((e) => e.category === "perancangan" && e.subCategory !== "hibah").reduce((s, e) => s + (e.amount ?? 0), 0),
      perancanganHibah: entries.filter((e) => e.category === "perancangan" && e.subCategory === "hibah").reduce((s, e) => s + (e.amount ?? 0), 0),
      pengurusanBerlian: entries.filter((e) => e.category === "pengurusan" && e.subCategory === "berlian").reduce((s, e) => s + (e.count ?? 0), 0),
      pengurusanMutiara: entries.filter((e) => e.category === "pengurusan" && e.subCategory === "mutiara").reduce((s, e) => s + (e.count ?? 0), 0),
      pengurusanTotal: entries.filter((e) => e.category === "pengurusan").reduce((s, e) => s + (e.count ?? 0), 0),
      pengurusanByPackage: wasitahByPackage(entries),
      kesPusakaBesar: entries.filter((e) => e.category === "kesPusaka" && e.subCategory === "besar").reduce((s, e) => s + (e.amount ?? 0), 0),
      kesPusakaKecil: entries.filter((e) => e.category === "kesPusaka" && e.subCategory === "kecil").reduce((s, e) => s + (e.amount ?? 0), 0),
      collectionTotal: collectedByUid.get(member.uid) ?? 0,
    };

    const konvensyen = konvensyenFromSales(allEntries, member.dateLicensed);
    const inP = entries.filter((e) => inPeriod(e.date, period));
    const sum = (list: SaleEntry[], field: "amount" | "count") => list.reduce((t, e) => t + (e[field] ?? 0), 0);
    const periodSales = {
      perancangan: sum(inP.filter((e) => e.category === "perancangan"), "amount"),
      wasitah: sum(inP.filter((e) => e.category === "pengurusan"), "count"),
      wasitahByPackage: wasitahByPackage(inP),
      pusaka: sum(inP.filter((e) => e.category === "kesPusaka"), "amount"),
    };

    return {
      uid: member.uid,
      name: member.name,
      daieId: member.daieId,
      rank: member.rank,
      unitId: member.unitId,
      score: scoresByUid.get(member.uid)!,
      sales,
      konvensyen,
      konvensyenQualified: konvensyen.every((c) => c.met),
      yoy: { prev: prevFyPerancangan(member), ytd: ytdPerancangan(entries, window) },
      periodSales,
      active: isActiveStatus(member),
    };
  });
  return { rows, dpmGroups };
}

// --- Group Konvensyen standing (report card page 2) ------------------------

/** One person's Konvensyen figures for the FY, for the report card's optional group page. */
export interface GroupAwardRow {
  uid: string;
  name: string;
  daieId: string;
  rank: CurrentUser["rank"];
  /** The report's own daie, someone they recruited, or someone further down (with who recruited them). */
  relation: "self" | "direct" | "indirect";
  recruiterName: string | null;
  rookie: boolean;
  /** Any Perancangan, Al-Wasitah or Kes Pusaka in the period. */
  producer: boolean;
  perancangan: number;
  /** Al-Wasitah cases, every package. */
  wasitah: number;
  pusaka: number;
  /** RRT: direct recruits who joined within the FY. */
  recruits: number;
  /** Month (YYYY-MM) they left this group on becoming a DPM (or someone above them did); null = still in it. */
  groupUntil: string | null;
}

/**
 * Konvensyen standing (HRT, WRT, PRT, RRT, with the rookie targets) for a
 * daie and everyone in their group (splitOwnGroup), direct and indirect,
 * over the whole Konvensyen period. Producers first, most Perancangan to
 * least; then everyone without production (agreed 2026-12-07).
 */
export async function getGroupAwardRows(leader: CurrentUser): Promise<GroupAwardRow[]> {
  const everyone = await getDownline(leader);
  // Someone promoted out of the group during the FY still appears, with a
  // note of when they left; anyone who left before the FY does not.
  const fyStart = KONVENSYEN_PERIOD.start.slice(0, 7);
  const people = [
    leader,
    ...splitOwnGroup(leader, everyone).own.filter((m) => !m.groupWindow?.before || m.groupWindow.before > fyStart),
  ];
  const entries = (await getSaleEntriesForUids(people.map((p) => p.uid))).filter((e) => isWithinKonvensyenPeriod(e.date));
  // Recruits are counted from everyone below the leader, so a recruit later
  // promoted to DPM still counts as their recruiter's recruit.
  const recruitsBy = new Map<string, number>();
  for (const m of everyone) if (m.uplineId && joinedInKonvensyenPeriod(m.dateJoined)) recruitsBy.set(m.uplineId, (recruitsBy.get(m.uplineId) ?? 0) + 1);

  const nameOf = new Map([leader, ...everyone].map((p) => [p.uid, p.name]));

  return people
    .map((p): GroupAwardRow => {
      const mine = entries.filter((e) => e.uid === p.uid);
      const total = (cat: string, field: "amount" | "count") => mine.filter((e) => e.category === cat).reduce((t, e) => t + (e[field] ?? 0), 0);
      const perancangan = total("perancangan", "amount");
      const wasitah = total("pengurusan", "count");
      const pusaka = total("kesPusaka", "amount");
      return {
        uid: p.uid,
        name: p.name,
        daieId: p.daieId,
        rank: p.rank,
        relation: p.uid === leader.uid ? "self" : p.uplineId === leader.uid ? "direct" : "indirect",
        recruiterName: p.uid === leader.uid || !p.uplineId ? null : (nameOf.get(p.uplineId) ?? null),
        rookie: isRookieEligible(p.dateLicensed),
        producer: perancangan > 0 || wasitah > 0 || pusaka > 0,
        perancangan,
        wasitah,
        pusaka,
        recruits: recruitsBy.get(p.uid) ?? 0,
        groupUntil: p.groupWindow?.before ?? null,
      };
    })
    .sort(
      (a, b) =>
        Number(b.producer) - Number(a.producer) ||
        b.perancangan - a.perancangan ||
        b.wasitah - a.wasitah ||
        b.pusaka - a.pusaka ||
        b.recruits - a.recruits ||
        a.name.localeCompare(b.name),
    );
}

// --- Konvensyen & FY report -------------------------------------------------

/**
 * Award progress for many daie at once, from the cached group-wide sales
 * (loadSalesWithUnit) rather than a query per person — the Group Admin view
 * covers everyone. Awards are personal, so every sale a daie made in the
 * period counts, whichever unit it was booked under.
 */
export async function getKonvensyenRows(members: CurrentUser[]): Promise<KonvensyenRow[]> {
  const { sales } = await loadSalesWithUnit();
  const byUid = new Map<string, UnitSale[]>();
  for (const s of sales) {
    const list = byUid.get(s.uid);
    if (list) list.push(s);
    else byUid.set(s.uid, [s]);
  }
  return members.map((m) => ({
    uid: m.uid,
    name: m.name,
    daieId: m.daieId,
    rank: m.rank,
    unitId: m.unitId,
    konvensyen: konvensyenFromSales(byUid.get(m.uid) ?? [], m.dateLicensed),
  }));
}

// --- CPD & Training -----------------------------------------------------

function toTrainingWithId(doc: QueryDocumentSnapshot<DocumentData>): TrainingWithId {
  const data = doc.data() as TrainingDoc;
  return {
    id: doc.id,
    title: data.title,
    description: data.description ?? null,
    provider: data.provider,
    cpdHours: data.cpdHours,
    date: data.date,
    location: data.location ?? null,
    qrToken: data.qrToken ?? null,
    requiredForOnboarding: data.requiredForOnboarding === true,
    createdBy: data.createdBy,
  };
}

export async function getTrainings(): Promise<TrainingWithId[]> {
  const snap = await adminDb.collection("trainings").orderBy("date", "desc").get();
  return snap.docs.map(toTrainingWithId);
}

export async function getTrainingById(id: string): Promise<TrainingWithId | null> {
  const doc = await adminDb.collection("trainings").doc(id).get();
  if (!doc.exists) return null;
  return toTrainingWithId(doc as QueryDocumentSnapshot<DocumentData>);
}

function toTrainingAttendanceEntry(doc: QueryDocumentSnapshot<DocumentData>): TrainingAttendanceEntry {
  const data = doc.data() as TrainingAttendanceDoc;
  const markedAt = data.markedAt as unknown as { toDate: () => Date } | null;
  return {
    id: doc.id,
    trainingId: data.trainingId,
    uid: data.uid,
    method: data.method,
    markedAt: markedAt ? markedAt.toDate().toISOString() : new Date().toISOString(),
  };
}

/** One specific (training, uid) attendance record, or null — for the QR check-in page's "have you already checked in" check. */
export async function getAttendanceRecordForUid(trainingId: string, uid: string): Promise<TrainingAttendanceEntry | null> {
  const doc = await adminDb.collection("trainingAttendance").doc(`${trainingId}_${uid}`).get();
  if (!doc.exists) return null;
  return toTrainingAttendanceEntry(doc as QueryDocumentSnapshot<DocumentData>);
}

/** Every attendance record for one training — for the admin's per-training attendee list. */
export async function getAttendanceForTraining(trainingId: string): Promise<TrainingAttendanceEntry[]> {
  const snap = await adminDb.collection("trainingAttendance").where("trainingId", "==", trainingId).get();
  return snap.docs.map(toTrainingAttendanceEntry);
}

/** Every attendance record for one daie — for their own CPD summary. */
export async function getAttendanceForUid(uid: string): Promise<TrainingAttendanceEntry[]> {
  const snap = await adminDb.collection("trainingAttendance").where("uid", "==", uid).get();
  return snap.docs.map(toTrainingAttendanceEntry);
}

/** Every attendance record across the whole app — for the admin CPD export (detail + summary are both derived from this one query rather than one query per daie). */
export async function getAllTrainingAttendance(): Promise<TrainingAttendanceEntry[]> {
  const snap = await adminDb.collection("trainingAttendance").get();
  return snap.docs.map(toTrainingAttendanceEntry);
}

export interface CpdSummary {
  totalHours: number;
  kausarHours: number;
  wasiyyahHours: number;
  records: Array<{ training: TrainingWithId; method: TrainingAttendanceEntry["method"]; markedAt: string }>;
}

/** One daie's full CPD picture — total hours (split by provider) and the underlying list of attended trainings, joined in-memory against the (already-fetched) training catalog. */
export function computeCpdSummary(attendance: TrainingAttendanceEntry[], trainingsById: Map<string, TrainingWithId>): CpdSummary {
  const records = attendance
    .map((a) => {
      const training = trainingsById.get(a.trainingId);
      return training ? { training, method: a.method, markedAt: a.markedAt } : null;
    })
    .filter((r): r is NonNullable<typeof r> => r !== null)
    .sort((a, b) => b.training.date.localeCompare(a.training.date));

  let kausarHours = 0;
  let wasiyyahHours = 0;
  for (const r of records) {
    if (r.training.provider === "kausar") kausarHours += r.training.cpdHours;
    else wasiyyahHours += r.training.cpdHours;
  }

  return { totalHours: kausarHours + wasiyyahHours, kausarHours, wasiyyahHours, records };
}

export async function getCpdSummaryForUid(uid: string): Promise<CpdSummary> {
  const [attendance, trainings] = await Promise.all([getAttendanceForUid(uid), getTrainings()]);
  const trainingsById = new Map(trainings.map((t) => [t.id, t]));
  return computeCpdSummary(attendance, trainingsById);
}

/** My Onboarding status for one daie — see lib/onboarding.ts for the grouping/completion logic. */
export async function getOnboardingStatusForUid(uid: string): Promise<OnboardingStatus> {
  const [trainings, attendance] = await Promise.all([getTrainings(), getAttendanceForUid(uid)]);
  return computeOnboardingStatus(trainings, attendance);
}

// Re-exported for existing server-side call sites — the real definition
// moved to lib/constants.ts (a client-safe module) so Client Components
// like team-tree.tsx can use it without pulling this "server-only" file
// (and the Admin SDK it wraps) into the browser bundle.
export { unitLabel } from "@/lib/constants";
