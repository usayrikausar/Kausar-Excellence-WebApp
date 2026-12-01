// Tops up the STAGING demo data for one month (default: this month) without
// wiping anything — seed-staging-demo.mjs --reset would also replace every
// demo login's password. For each demo daie with no activities yet in that
// month, it adds activities, a sale where planned, and presented prospects,
// planned so the traffic light shows a mix: ~35% Green, ~30% Amber, ~20%
// Red, ~15% Black (same mix as the seed).
//
// Sales use the current entry format (2026-11-19): Perancangan with one total,
// products, an optional promotion and sometimes a deposit; Al Wasitah in all
// five packages.
//
// Usage (dry run unless --apply):
//   node scripts/topup-staging-month.mjs "<staging key.json>" [YYYY-MM] [--apply]

import fs from "node:fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";

const args = process.argv.slice(2);
const keyPath = args[0];
const APPLY = args.includes("--apply");
const monthArg = args.find((a) => /^\d{4}-\d{2}$/.test(a));
if (!keyPath) {
  console.error('Usage: node scripts/topup-staging-month.mjs "<staging key.json>" [YYYY-MM] [--apply]');
  process.exit(1);
}
const key = JSON.parse(fs.readFileSync(keyPath, "utf8"));
if (!String(key.project_id).startsWith("staging-")) {
  console.error(`Refusing to run: ${key.project_id} is not a staging project.`);
  process.exit(1);
}
initializeApp({ credential: cert(key), projectId: key.project_id });
const db = getFirestore();

const TODAY = new Date();
const MONTH = monthArg ?? new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 7);
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
const choice = (arr) => arr[randInt(0, arr.length - 1)];
const chance = (p) => Math.random() < p;
function dayInMonth() {
  const [y, m] = MONTH.split("-").map(Number);
  const last = new Date(y, m, 0).getDate();
  const d = new Date(Date.UTC(y, m - 1, randInt(1, last), 4));
  return d > TODAY ? new Date(Date.UTC(TODAY.getUTCFullYear(), TODAY.getUTCMonth(), Math.max(1, TODAY.getUTCDate() - randInt(0, 3)), 4)) : d;
}

// Traffic-light targets, mirrored from src/lib/scoring.ts (weekly × days-in-month / 7).
const [Y, M] = MONTH.split("-").map(Number);
const WEEKS = new Date(Y, M, 0).getDate() / 7;
const T = { training: Math.round(WEEKS), reach: Math.round(30 * WEEKS), presentations: Math.round(6 * WEEKS), prosper: 2, sales: 10_000 };

const CHEAP = ["training", "reach", "prosper", "sales"];
function planMonth() {
  const r = Math.random();
  const pick = (n) => [...CHEAP].sort(() => Math.random() - 0.5).slice(0, n);
  if (r < 0.35) return { color: "Green", hits: new Set([...CHEAP, ...(chance(0.3) ? ["presentations"] : [])]) };
  if (r < 0.65) return { color: "Amber", hits: new Set(pick(3)) };
  if (r < 0.85) return { color: "Red", hits: new Set(pick(2)) };
  return { color: "Black", hits: new Set(pick(chance(0.5) ? 1 : 0)) };
}

const REACH_METHODS = ["booth", "live_tiktok", "social_media", "direct_approach", "talk", "project200", "other"];
const NOTES = ["Booth di Mydin", "Live TikTok malam Jumaat", "Taklimat di surau taman", "Panggilan susulan", "Program komuniti", null];
const PRODUCTS = ["Hibah Komprehensif Hartanah", "Pra Hibah Hartanah", "Hibah Tabung Haji", "Pra Hibah Tabung Haji", "Hibah Barang Kemas", "Hibah Unit Trust", "Hibah ASB", "At Tijarah", "Kasihku", "Wasiat"];
const PROMOS = ["Promosi HK 45%", "Promosi Merdeka", "Hibah RM499"];
const PACKAGES = ["berlian", "mutiara", "intan", "khairat_silver", "khairat_gold"];
const SOURCES = ["booth", "live_tiktok", "social_media", "direct_approach", "referral", "talk", "project200"];
const MALE = ["Ahmad Faizal", "Muhammad Hafiz", "Azman Rizal", "Ridzuan Shah", "Zulkifli Anuar", "Firdaus Iskandar", "Nazri Fitri", "Farid Hakimi", "Haziq Irfan"];
const FEMALE = ["Siti Aisyah", "Nurul Huda", "Farah Diyana", "Aina Shafiqah", "Fatimah Zahra", "Amira Syafiqah", "Izzati Hana", "Salmah Aminah"];
const FATHERS = ["Ahmad", "Ismail", "Hassan", "Rahman", "Yusof", "Osman", "Abdullah", "Zainal", "Kassim", "Salleh"];
const prospectName = () => (chance(0.5) ? `${choice(MALE)} bin ${choice(FATHERS)}` : `${choice(FEMALE)} binti ${choice(FATHERS)}`);

let batch = db.batch();
let ops = 0;
const pending = [];
function put(ref, data) {
  if (!APPLY) return;
  batch.set(ref, data);
  if (++ops >= 400) {
    pending.push(batch.commit());
    batch = db.batch();
    ops = 0;
  }
}
const stats = { activities: 0, sales: 0, collections: 0, prospects: 0 };

function prospect(daie, stageDates, extra = {}) {
  const ref = db.collection("prospects").doc();
  for (const [stage, at] of stageDates) {
    put(ref.collection("updates").doc(), { uid: daie.uid, stage, note: stage === "initial_contact" ? "Hubungan pertama." : "Sesi pertemuan dengan klien.", nextFollowUpDate: null, date: iso(at), createdAt: Timestamp.fromDate(at) });
  }
  const [lastStage, lastAt] = stageDates[stageDates.length - 1];
  put(ref, {
    uid: daie.uid, name: prospectName(), phone: `01${randInt(0, 9)}-${randInt(1000000, 9999999)}`, details: null, source: choice(SOURCES),
    age: randInt(25, 65), birthdate: null, email: null, profession: choice(["management", "executive", "business_owner", "self_employed", "retired"]),
    professionOther: null, governmentTahap: "not_applicable", organizationName: null, incomeBracket: choice(["below_5k", "5k_10k", "10k_15k", "15k_20k"]),
    importantDate: null, importantDateLabel: null, faraidNotes: null,
    stage: lastStage, status: "active", nextFollowUpDate: iso(addDays(TODAY, randInt(1, 21))), linkedSaleId: null,
    createdAt: Timestamp.fromDate(stageDates[0][1]), updatedAt: Timestamp.fromDate(lastAt),
    ...extra,
  });
  stats.prospects++;
  return ref;
}

function perancanganCase(daie, amount) {
  const signed = dayInMonth();
  const saleRef = db.collection("sales").doc();
  const prospectRef = prospect(daie, [["initial_contact", addDays(signed, -randInt(10, 25))], ["present", addDays(signed, -randInt(3, 9))], ["present_solution", signed]], { linkedSaleId: saleRef.id });
  const products = [...PRODUCTS].sort(() => Math.random() - 0.5).slice(0, randInt(1, 3));
  put(saleRef, {
    uid: daie.uid, category: "perancangan", subCategory: null, amount, count: null, products, promotion: chance(0.4) ? choice(PROMOS) : null,
    date: Timestamp.fromDate(signed), createdAt: FieldValue.serverTimestamp(), prospectId: prospectRef.id, unitId: daie.unitId,
  });
  stats.sales++;
  if (chance(0.6)) {
    put(db.collection("collections").doc(), { uid: daie.uid, saleRef: saleRef.id, kind: "deposit", amountCollected: Math.round(amount * choice([0.3, 0.4, 0.5]) / 100) * 100, date: Timestamp.fromDate(signed), createdAt: FieldValue.serverTimestamp(), prospectId: prospectRef.id, note: "Deposit" });
    stats.collections++;
  }
}

const users = await db.collection("users").get();
const demo = users.docs.filter((d) => String(d.get("daieId")).startsWith("DEMO-") && !d.get("isStaff")).map((d) => ({ uid: d.id, name: d.get("name"), unitId: d.get("unitId") }));
const acts = await db.collection("activities").select("uid", "date").get();
const hasMonth = new Set(acts.docs.filter((d) => String(d.get("date")).startsWith(MONTH)).map((d) => d.get("uid")));
const todo = demo.filter((d) => !hasMonth.has(d.uid));

console.log(`Project ${key.project_id} · month ${MONTH} · targets ${JSON.stringify(T)}`);
console.log(`Demo daie: ${demo.length} · already have ${MONTH} activities: ${demo.length - todo.length} · to top up: ${todo.length}`);

const colors = { Green: 0, Amber: 0, Red: 0, Black: 0 };
for (const daie of todo) {
  const plan = planMonth();
  colors[plan.color]++;
  const h = plan.hits;
  const add = (data) => { put(db.collection("activities").doc(), { uid: daie.uid, note: null, reachCount: 0, ...data, date: iso(dayInMonth()), createdAt: FieldValue.serverTimestamp() }); stats.activities++; };

  const trainings = h.has("training") ? T.training + randInt(0, 1) : randInt(0, Math.max(0, T.training - 2));
  for (let i = 0; i < trainings; i++) add({ type: "training", note: choice(["Sesi KWEB", "Mentoring dengan upline", "Latihan produk", null]) });

  let reach = h.has("reach") ? T.reach + randInt(5, 40) : randInt(20, Math.round(T.reach * 0.7));
  while (reach > 0) { const n = Math.min(reach, randInt(8, 40)); add({ type: choice(REACH_METHODS), reachCount: n, note: choice(NOTES) }); reach -= n; }

  const invites = h.has("prosper") ? randInt(2, 3) : randInt(0, 1);
  for (let i = 0; i < invites; i++) add({ type: "prosper_invite" });

  // Sales criterion: one solid case over RM10k when planned, else a small one sometimes.
  if (h.has("sales")) perancanganCase(daie, randInt(110, 250) * 100);
  else if (chance(0.4)) perancanganCase(daie, randInt(15, 80) * 100);
  // Al Wasitah now and then, any of the five packages (doesn't count toward the RM sales criterion).
  if (chance(0.35)) {
    put(db.collection("sales").doc(), { uid: daie.uid, category: "pengurusan", subCategory: choice(PACKAGES), amount: null, count: chance(0.8) ? 1 : 2, date: Timestamp.fromDate(dayInMonth()), createdAt: FieldValue.serverTimestamp(), prospectId: null, unitId: daie.unitId });
    stats.sales++;
  }

  // Presentations: enough prospects presented to this month when planned, a few otherwise.
  const presentations = h.has("presentations") ? T.presentations + randInt(0, 2) : randInt(1, 6);
  for (let i = 0; i < presentations; i++) {
    const presented = dayInMonth();
    const contacted = new Date(Math.max(Date.UTC(Y, M - 1, 1, 4), addDays(presented, -randInt(0, 5)).getTime()));
    prospect(daie, [["initial_contact", contacted], ["present", presented]]);
  }
}

console.log(`Planned colours: ${JSON.stringify(colors)}`);
console.log(`Would add: ${JSON.stringify(stats)}`);
if (!APPLY) {
  console.log("Dry run — nothing written. Re-run with --apply.");
  process.exit(0);
}
if (ops > 0) pending.push(batch.commit());
await Promise.all(pending);
console.log("Written.");
