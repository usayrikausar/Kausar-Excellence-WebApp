// Records the month a daie became a DPM (users.dpmSince, "YYYY-MM").
// Group rule confirmed with Wasiyyah 2026-12-07: a DM promoted to DPM stays
// in their upline DPM's group until the promotion month; from that month on
// they and their team are their own group (lib/data.ts splitOwnGroup). DPMs
// with no dpmSince were promoted before the FY and are never in the upline's
// group.
//
// Usage (dry run unless --apply):
//   node scripts/set-dpm-since-production.mjs <service-account.json> <kod>=<YYYY-MM> [...] [--apply]
//   <kod>=- clears it.

import { readFileSync } from "node:fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const [keyPath, ...pairs] = args.filter((a) => a !== "--apply");
if (!keyPath || pairs.length === 0) {
  console.error("Usage: node scripts/set-dpm-since-production.mjs <service-account.json> <kod>=<YYYY-MM> [...] [--apply]");
  process.exit(1);
}
const serviceAccount = JSON.parse(readFileSync(keyPath, "utf8"));
if (serviceAccount.project_id !== "kausar-excellence-web-app") {
  console.error(`Refusing to run: key belongs to project "${serviceAccount.project_id}", expected "kausar-excellence-web-app".`);
  process.exit(1);
}
initializeApp({ credential: cert(serviceAccount), projectId: serviceAccount.project_id });
const db = getFirestore();

const updates = [];
for (const pair of pairs) {
  const [kod, month] = pair.split("=");
  if (!kod || !(month === "-" || /^\d{4}-(0[1-9]|1[0-2])$/.test(month ?? ""))) throw new Error(`Bad argument "${pair}" — expected <kod>=<YYYY-MM> or <kod>=-`);
  const docs = (await db.collection("users").where("daieId", "==", kod).get()).docs.filter((d) => !d.get("isStaff") && !d.get("mergedInto"));
  if (docs.length !== 1) throw new Error(`Kod ${kod}: expected one profile, found ${docs.length}.`);
  const d = docs[0];
  if (month !== "-" && d.get("rank") !== "DPM") throw new Error(`Kod ${kod} (${d.get("name")}) is ${d.get("rank")}, not DPM.`);
  console.log(`${kod} ${d.get("name")}: dpmSince ${d.get("dpmSince") ?? "—"} -> ${month === "-" ? "—" : month}`);
  updates.push({ ref: d.ref, value: month === "-" ? FieldValue.delete() : month });
}
if (!APPLY) {
  console.log("Dry run — nothing written. Re-run with --apply.");
  process.exit(0);
}
const batch = db.batch();
for (const u of updates) batch.update(u.ref, { dpmSince: u.value });
await batch.commit();
console.log(`Updated ${updates.length} profile(s).`);
