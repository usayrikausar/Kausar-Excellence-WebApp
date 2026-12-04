// Gives every daie profile that has no upline the upline the Perunding sheet
// says they have (agreed 2026-12-04: 724 profiles had none, 132 of them with
// sales, so their DPM/DM never saw them in My Team or group totals).
//
//   - Source: scripts/roster_import_v2.json (parse of "Perunding Kausar Group").
//   - Profiles are matched to sheet rows like sync-perunding-sheet-production:
//     Daie ID (incl. formerDaieIds of a merged profile), then email, then the
//     roster link (appAccountUid) for company codes such as the KDE's.
//   - Upline = the nearest person up the sheet's chain who has a profile here.
//   - Unit is never changed; profiles whose unit differs from the upline's are
//     listed for a human to check.
//   - lineagePath is rebuilt for the linked profiles and for their existing
//     downline. Nothing else is touched. A link that would make a loop is
//     skipped and reported.
//
// Usage (dry run unless --apply):
//   node scripts/link-uplines-production.mjs <service-account.json> [--apply]

import { readFileSync, writeFileSync } from "node:fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const [keyPath, flag] = process.argv.slice(2);
const APPLY = flag === "--apply";
if (!keyPath) {
  console.error("Usage: node scripts/link-uplines-production.mjs <service-account.json> [--apply]");
  process.exit(1);
}
const serviceAccount = JSON.parse(readFileSync(keyPath, "utf8"));
if (serviceAccount.project_id !== "kausar-excellence-web-app") {
  console.error(`Refusing to run: key belongs to project "${serviceAccount.project_id}", expected "kausar-excellence-web-app".`);
  process.exit(1);
}
initializeApp({ credential: cert(serviceAccount), projectId: serviceAccount.project_id });
const db = getFirestore();
const norm = (e) => (e ?? "").trim().toLowerCase();

const records = JSON.parse(readFileSync(new URL("./roster_import_v2.json", import.meta.url), "utf8")).filter(
  (r) => !(r.flags ?? []).includes("synthetic_root"),
);
const byRosterId = new Map(records.map((r) => [r.rosterId, r]));
const [usersSnap, rosterSnap, salesSnap] = await Promise.all([
  db.collection("users").get(),
  db.collection("roster").select("appAccountUid").get(),
  db.collection("sales").select("uid").get(),
]);
const users = new Map(usersSnap.docs.filter((d) => !d.get("isStaff") && !d.get("mergedInto")).map((d) => [d.id, d.data()]));
const producers = new Set(salesSnap.docs.map((s) => s.get("uid")));

// --- Match sheet rows to profiles --------------------------------------------
const uidsByKod = new Map();
const uidByEmail = new Map();
for (const [uid, u] of users) {
  for (const k of [u.daieId, ...(u.formerDaieIds ?? [])]) if (k) uidsByKod.set(String(k), [...(uidsByKod.get(String(k)) ?? []), uid]);
  if (u.email) uidByEmail.set(norm(u.email), uid);
}
const sheetKodCount = new Map();
for (const r of records) if (r.daieId) sheetKodCount.set(String(r.daieId), (sheetKodCount.get(String(r.daieId)) ?? 0) + 1);

const matched = new Map(); // rosterId -> uid
const taken = new Set();
const link = (rid, uid) => { if (uid && users.has(uid) && !matched.has(rid) && !taken.has(uid)) { matched.set(rid, uid); taken.add(uid); } };
for (const r of records) {
  if (!r.daieId || sheetKodCount.get(String(r.daieId)) !== 1) continue;
  const uids = uidsByKod.get(String(r.daieId)) ?? [];
  if (uids.length === 1) link(r.rosterId, uids[0]);
  else if (uids.length > 1) {
    const byEmail = r.email ? uidByEmail.get(norm(r.email)) : null;
    link(r.rosterId, byEmail && uids.includes(byEmail) ? byEmail : uids.find((u) => !users.get(u).recordOnly) ?? uids[0]);
  }
}
for (const r of records) if (!matched.has(r.rosterId) && r.email) link(r.rosterId, uidByEmail.get(norm(r.email)));
for (const d of rosterSnap.docs) if (byRosterId.has(d.id)) link(d.id, d.get("appAccountUid"));
const rosterIdByUid = new Map([...matched].map(([rid, uid]) => [uid, rid]));

// --- New uplines ----------------------------------------------------------------
const targets = [...users.entries()].filter(([, u]) => !u.uplineId && u.rank !== "KDE");
const newUpline = new Map(); // uid -> { up, hops }
const notOnSheet = [];
const noAncestor = [];
for (const [uid, u] of targets) {
  const rid = rosterIdByUid.get(uid);
  if (!rid) { notOnSheet.push({ daieId: u.daieId, name: u.name, unit: u.unitId, status: u.sheetStatus ?? "", sales: producers.has(uid) ? "yes" : "" }); continue; }
  let cur = byRosterId.get(rid)?.uplineRosterId ?? null;
  let hops = 0;
  const seen = new Set();
  let up = null;
  while (cur && !seen.has(cur)) {
    seen.add(cur); hops++;
    const m = matched.get(cur);
    if (m && m !== uid) { up = m; break; }
    cur = byRosterId.get(cur)?.uplineRosterId ?? null;
  }
  if (up) newUpline.set(uid, { up, hops });
  else noAncestor.push({ daieId: u.daieId, name: u.name, unit: u.unitId });
}

// Not on the sheet, or no one above them has a profile: under their unit's KDE
// (agreed 2026-12-04).
const kdeByUnit = new Map();
for (const [uid, u] of users) if (u.rank === "KDE" && !kdeByUnit.has(u.unitId)) kdeByUnit.set(u.unitId, uid);
for (const list of [notOnSheet, noAncestor]) {
  for (const row of list) {
    const uid = targets.find(([, u]) => u.daieId === row.daieId && u.name === row.name)?.[0];
    const kde = kdeByUnit.get(row.unit);
    if (uid && kde && kde !== uid) { newUpline.set(uid, { up: kde, hops: 0 }); row.placedUnder = users.get(kde).name; }
  }
}

// --- Lineage, with loop check ------------------------------------------------------
const parentOf = (uid) => newUpline.get(uid)?.up ?? users.get(uid)?.uplineId ?? null;
const memo = new Map();
const loops = [];
function lineage(uid, stack = new Set()) {
  if (memo.has(uid)) return memo.get(uid);
  if (stack.has(uid)) return null; // loop
  stack.add(uid);
  const p = parentOf(uid);
  let path;
  if (!p || !users.has(p)) path = [];
  else {
    const pp = lineage(p, stack);
    path = pp === null ? null : [...pp, p];
  }
  stack.delete(uid);
  memo.set(uid, path);
  return path;
}
for (const uid of [...newUpline.keys()]) {
  memo.clear();
  if (lineage(uid) === null) {
    const u = users.get(uid);
    loops.push({ daieId: u.daieId, name: u.name, wouldBeUnder: users.get(newUpline.get(uid).up)?.name });
    newUpline.delete(uid);
  }
}
memo.clear();

const linked = new Set(newUpline.keys());
const writes = []; // { uid, patch }
let downlineRepathed = 0;
for (const [uid, u] of users) {
  const affected = linked.has(uid) || (u.lineagePath ?? []).some((x) => linked.has(x)) || linked.has(u.uplineId);
  if (!affected) continue;
  const path = lineage(uid);
  if (path === null) continue;
  const patch = {};
  if (linked.has(uid)) patch.uplineId = newUpline.get(uid).up;
  if (JSON.stringify(path) !== JSON.stringify(u.lineagePath ?? [])) patch.lineagePath = path;
  if (Object.keys(patch).length) {
    writes.push({ uid, patch });
    if (!linked.has(uid)) downlineRepathed++;
  }
}

// --- Report -----------------------------------------------------------------------------
const summary = {};
const unitMismatch = [];
const perUpline = new Map();
for (const [uid, { up, hops }] of newUpline) {
  const u = users.get(uid), x = users.get(up);
  const k = `upline ${x.rank}${hops === 0 ? " (unit KDE, not on sheet)" : hops === 1 ? " (direct on sheet)" : " (nearest with a profile)"}`;
  summary[k] ??= { profiles: 0, withSales: 0 };
  summary[k].profiles++;
  if (producers.has(uid)) summary[k].withSales++;
  if (u.unitId !== x.unitId) unitMismatch.push({ daieId: u.daieId, name: u.name, unit: u.unitId, upline: `${x.daieId} ${x.name}`, uplineUnit: x.unitId });
  const e = perUpline.get(up) ?? { upline: `${x.daieId} ${x.name}`, rank: x.rank, unit: x.unitId, newDownline: 0, withSales: 0 };
  e.newDownline++; if (producers.has(uid)) e.withSales++;
  perUpline.set(up, e);
}
console.log(`Profiles with no upline (excl. KDE): ${targets.length}`);
console.log(`Will link: ${newUpline.size} · existing downline re-pathed: ${downlineRepathed} · total writes: ${writes.length}`);
console.table(summary);
const byUnit = {};
for (const [uid] of newUpline) { const k = users.get(uid).unitId; byUnit[k] ??= { linked: 0, withSales: 0 }; byUnit[k].linked++; if (producers.has(uid)) byUnit[k].withSales++; }
console.log("By unit:"); console.table(byUnit);
const top = [...perUpline.values()].sort((a, b) => b.newDownline - a.newDownline);
console.log(`Uplines gaining downline: ${top.length} (top 25)`); console.table(top.slice(0, 25));
console.log(`Unit differs from the upline's (unit kept, check): ${unitMismatch.length}`); console.table(unitMismatch);
console.log(`Not on the Perunding sheet (placed under unit KDE): ${notOnSheet.length}`); console.table(notOnSheet);
if (noAncestor.length) { console.log(`On the sheet but no one above them has a profile: ${noAncestor.length}`); console.table(noAncestor); }
if (loops.length) { console.log(`Skipped, would make a loop: ${loops.length}`); console.table(loops); }

const outFile = process.env.LINK_UPLINES_REPORT;
if (outFile) writeFileSync(outFile, JSON.stringify({ top, unitMismatch, notOnSheet, noAncestor, loops }, null, 2));

if (!APPLY) {
  console.log("\nDry run — nothing written. Re-run with --apply.");
  process.exit(0);
}
for (let i = 0; i < writes.length; i += 400) {
  const batch = db.batch();
  for (const { uid, patch } of writes.slice(i, i + 400)) batch.update(db.collection("users").doc(uid), patch);
  await batch.commit();
}
console.log(`Linked ${newUpline.size} profiles; ${writes.length} writes.`);
