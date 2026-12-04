// Merges one daie profile into another when the same person was registered
// under two Kods (first case, agreed 2026-12-04: Zarina Binti Jamaludin,
// 57703 -> 85424). Everything recorded under the old profile moves to the
// current one; the old profile is kept, expired, marked mergedInto.
//
//   - Moves docs whose uid is the old profile: sales, collections, activities,
//     prospects (and their updates), contestProgress, achievements;
//     trainingAttendance is re-keyed; goals / wasitahSubscription are copied
//     only if the current profile has none. Sheet-import tags (sourceDaieId)
//     are kept as they were, for traceability.
//   - fyHistory figures are added together.
//   - The old profile's downline moves under the current one (lineagePath too).
//   - If the current profile has no upline, it takes the old one's.
//   - Current profile gets formerDaieIds += old Kod, so the sheet imports
//     (Konvensyen monthly, FY history) send that Kod's figures to it.
//
// Usage (dry run unless --apply):
//   node scripts/merge-profiles-production.mjs <service-account.json> <oldKod> <currentKod> [--apply]

import { readFileSync } from "node:fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

const [keyPath, fromKod, intoKod, flag] = process.argv.slice(2);
const APPLY = flag === "--apply";
if (!keyPath || !fromKod || !intoKod) {
  console.error("Usage: node scripts/merge-profiles-production.mjs <service-account.json> <oldKod> <currentKod> [--apply]");
  process.exit(1);
}
const serviceAccount = JSON.parse(readFileSync(keyPath, "utf8"));
if (serviceAccount.project_id !== "kausar-excellence-web-app") {
  console.error(`Refusing to run: key belongs to project "${serviceAccount.project_id}", expected "kausar-excellence-web-app".`);
  process.exit(1);
}
initializeApp({ credential: cert(serviceAccount), projectId: serviceAccount.project_id });
const db = getFirestore();

async function profile(kod) {
  const docs = (await db.collection("users").where("daieId", "==", kod).get()).docs.filter((d) => !d.get("isStaff"));
  if (docs.length !== 1) throw new Error(`Kod ${kod}: expected one profile, found ${docs.length}.`);
  return docs[0];
}
const from = await profile(fromKod);
const into = await profile(intoKod);
if (from.id === into.id) throw new Error("Same profile.");
if (from.get("mergedInto")) throw new Error(`${fromKod} is already merged into ${from.get("mergedInto")}.`);
console.log(`Merge ${fromKod} (${from.get("name")}, ${from.get("sheetStatus")}) -> ${intoKod} (${into.get("name")}, ${into.get("sheetStatus")})`);

const ops = []; // (batch) => void
const plan = {};
const note = (k, n = 1) => (plan[k] = (plan[k] ?? 0) + n);

// 1. Docs that carry the uid.
for (const c of ["sales", "collections", "activities", "prospects", "contestProgress", "achievements"]) {
  const snap = await db.collection(c).where("uid", "==", from.id).get();
  for (const d of snap.docs) { ops.push((b) => b.update(d.ref, { uid: into.id })); note(c); }
}
// Prospect updates live under each prospect; walk the old profile's prospects
// (a collection-group query on updates.uid has no index in production).
const ownProspects = await db.collection("prospects").where("uid", "==", from.id).get();
for (const p of ownProspects.docs) {
  const updates = await p.ref.collection("updates").where("uid", "==", from.id).get();
  for (const d of updates.docs) { ops.push((b) => b.update(d.ref, { uid: into.id })); note("prospect updates"); }
}
const attendance = await db.collection("trainingAttendance").where("uid", "==", from.id).get();
for (const d of attendance.docs) {
  const target = db.collection("trainingAttendance").doc(`${d.get("trainingId")}_${into.id}`);
  ops.push((b) => { b.set(target, { ...d.data(), uid: into.id }); b.delete(d.ref); });
  note("trainingAttendance");
}
for (const c of ["goals", "wasitahSubscription"]) {
  const [src, dst] = await Promise.all([db.collection(c).doc(from.id).get(), db.collection(c).doc(into.id).get()]);
  if (src.exists && !dst.exists) { ops.push((b) => b.set(dst.ref, src.data())); note(c); }
}

// 2. fyHistory.
const fyFrom = from.get("fyHistory") ?? {};
const fyInto = { ...(into.get("fyHistory") ?? {}) };
for (const [fy, v] of Object.entries(fyFrom)) fyInto[fy] = { perancangan: Math.round(((fyInto[fy]?.perancangan ?? 0) + (v?.perancangan ?? 0)) * 100) / 100 };
if (Object.keys(fyFrom).length) note("fyHistory years", Object.keys(fyFrom).length);

// 3. Upline for the current profile (only if it has none).
const takeUpline = !into.get("uplineId") && from.get("uplineId");
const newUplineId = takeUpline ? from.get("uplineId") : into.get("uplineId") ?? null;
const newLineage = takeUpline ? from.get("lineagePath") ?? [] : into.get("lineagePath") ?? [];
if (takeUpline) note("upline set from old profile");

// 4. Downline of the old profile.
const subtree = await db.collection("users").where("lineagePath", "array-contains", from.id).get();
for (const d of subtree.docs) {
  const path = d.get("lineagePath") ?? [];
  const i = path.indexOf(from.id);
  const fixed = [...newLineage, into.id, ...path.slice(i + 1)];
  const patch = { lineagePath: fixed };
  if (d.get("uplineId") === from.id) patch.uplineId = into.id;
  ops.push((b) => b.update(d.ref, patch));
  note("downline profiles");
}
// If the current profile's own lineage changes, its existing downline follows.
if (takeUpline) {
  const own = await db.collection("users").where("lineagePath", "array-contains", into.id).get();
  for (const d of own.docs) {
    const path = d.get("lineagePath") ?? [];
    ops.push((b) => b.update(d.ref, { lineagePath: [...newLineage, into.id, ...path.slice(path.indexOf(into.id) + 1)] }));
    note("current profile's downline re-pathed");
  }
}

// 5. The two profiles.
ops.push((b) =>
  b.update(into.ref, {
    fyHistory: fyInto,
    formerDaieIds: FieldValue.arrayUnion(fromKod),
    ...(takeUpline ? { uplineId: newUplineId, lineagePath: newLineage } : {}),
  }),
);
ops.push((b) => b.update(from.ref, { sheetStatus: "expired", recordOnly: true, mergedInto: into.id, fyHistory: FieldValue.delete(), mergedAt: FieldValue.serverTimestamp() }));

console.table(plan);
console.log(`fyHistory after: ${JSON.stringify(fyInto)} · upline after: ${newUplineId ?? "none"}`);
if (!APPLY) {
  console.log("Dry run — nothing written. Re-run with --apply.");
  process.exit(0);
}
for (let i = 0; i < ops.length; i += 200) {
  const batch = db.batch();
  for (const op of ops.slice(i, i + 200)) op(batch);
  await batch.commit();
}
console.log(`Merged: ${ops.length} writes.`);
