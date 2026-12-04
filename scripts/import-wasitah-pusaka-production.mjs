// Imports Al Wasitah and Kes Pusaka from the group's "WASITAH PUSAKA
// PERANCANGAN KAUSAR GROUP (JULY 25 - SEPTEMBER 26)" sheet into live `sales`
// (input: scripts/wasitah_pusaka.json from scripts/parse_wasitah_pusaka.py).
// Agreed with the PIC 2026-11-26:
//   - Wasitah: one entry per daie per month, all as Berlian (the sheet has no
//     package split); the "EM" column (no month) goes into July 2025.
//   - Kes Pusaka: one entry per case, amount = CAJ; over RM10,000 = Besar
//     (RM20k+ normally, RM10k–20k during promotions), RM10,000 and below = Kecil.
//   - Tagged source "wasitah-pusaka-import": for each daie, month and category
//     it covers, the sheet replaces what was keyed in the app (lib/data.ts).
//   - unitId = the sheet's "Nama Kumpulan" / "GROUP DAIE" (unit at the time).
// Names are matched to profiles (no Kod in the sheet). Anyone with no profile
// gets a record-only one: from the Perunding sheet where they are on it, else
// a "NOKOD-…" profile in the sheet's unit with no upline.
// Re-runnable: deletes every doc with this source first.
//
// Usage (dry run unless --apply):
//   node scripts/import-wasitah-pusaka-production.mjs <service-account.json> [--apply]

import { readFileSync } from "node:fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";

const [keyPath, flag] = process.argv.slice(2);
const APPLY = flag === "--apply";
if (!keyPath) {
  console.error("Usage: node scripts/import-wasitah-pusaka-production.mjs <service-account.json> [--apply]");
  process.exit(1);
}
const serviceAccount = JSON.parse(readFileSync(keyPath, "utf8"));
if (serviceAccount.project_id !== "kausar-excellence-web-app") {
  console.error(`Refusing to run: key belongs to project "${serviceAccount.project_id}", expected "kausar-excellence-web-app".`);
  process.exit(1);
}
initializeApp({ credential: cert(serviceAccount), projectId: serviceAccount.project_id });
const db = getFirestore();

const SOURCE = "wasitah-pusaka-import";
const EM_MONTH = "2025-07";
const BESAR_ABOVE = 10_000;

const sheet = JSON.parse(readFileSync(new URL("./wasitah_pusaka.json", import.meta.url), "utf8"));
const roster = JSON.parse(readFileSync(new URL("./roster_import_v2.json", import.meta.url), "utf8")).filter((r) => !(r.flags ?? []).includes("synthetic_root"));

const unitOf = (g) => {
  g = String(g ?? "").toUpperCase();
  return g.includes("WEALTH") ? "kausar-wealth" : g.includes("GLOBAL") ? "kausar-global" : g.includes("ASPIRE") ? "kausar-aspire" : g.includes("INTISAR") ? "kausar-intisar" : g.includes("NUSRAH") ? "kausar-nusrah" : null;
};
const norm = (s) =>
  String(s ?? "").toUpperCase().replace(/@.*$/, " ").replace(/\b(BTE|BT)\b\.?/g, " BINTI ").replace(/[^A-Z0-9() ]/g, " ").replace(/\s+/g, " ").trim();
const STOP = new Set(["BIN", "BINTI", "SDN", "BHD", "PLT", "(", ")"]);
const tokens = (s) => norm(s).replace(/[()]/g, " ").split(" ").filter((t) => t && !STOP.has(t));
const plain = (s) => norm(s).replace(/\(.*?\)/g, " ").replace(/\s+/g, " ").trim();
const kodNum = (k) => (/^\d+$/.test(String(k)) ? Number(k) : 0);

// --- Live profiles -------------------------------------------------------
const usersSnap = await db.collection("users").get();
// Profiles merged into another (mergedInto) are never a target; their old Kod
// resolves to the current profile through formerDaieIds.
const users = usersSnap.docs.filter((d) => !d.get("isStaff") && !d.get("mergedInto")).map((d) => ({ uid: d.id, ...d.data() }));
const userById = new Map(users.map((u) => [u.uid, u]));
const byKod = new Map();
for (const u of users) for (const k of [u.daieId, ...(u.formerDaieIds ?? [])]) if (k) byKod.set(String(k), [...(byKod.get(String(k)) ?? []), u]);
// A Kod whose imported sales sit on another profile (e.g. a KDE company code on the KDE's own profile).
const salesSnap = await db.collection("sales").select("uid", "sourceDaieId").get();
const uidBySourceKod = new Map();
for (const s of salesSnap.docs) if (s.get("sourceDaieId")) uidBySourceKod.set(String(s.get("sourceDaieId")), s.get("uid"));

const better = (a, b) => {
  // Prefer a current (not expired), real (not record-only) profile, then the newest Kod.
  const score = (u) => (u.sheetStatus === "expired" ? 0 : 2) + (u.recordOnly ? 0 : 1);
  return score(b) - score(a) || kodNum(b.daieId ?? b.kod) - kodNum(a.daieId ?? a.kod);
};
function pick(cands, unit) {
  if (cands.length > 1 && unit && cands.some((c) => c.unitId === unit)) cands = cands.filter((c) => c.unitId === unit);
  return cands.length ? [...cands].sort(better)[0] : null;
}
function findLive(name, unit) {
  const n = plain(name), t = tokens(name);
  for (const test of [
    (u) => plain(u.name) === n,
    (u) => t.length >= 2 && t.every((x) => tokens(u.name).includes(x)),
    (u) => { const ut = tokens(u.name); return ut.length >= 2 && ut.every((x) => t.includes(x)); },
  ]) {
    const c = users.filter(test);
    if (c.length) return { user: pick(c, unit), many: c.length > 1 };
  }
  return null;
}
function findRoster(name, unit) {
  const t = tokens(name);
  const c = roster.filter((r) => t.length >= 2 && t.every((x) => tokens(r.name).includes(x)));
  return pick(c.map((r) => ({ ...r, kod: r.daieId })), unit);
}
const profileForKod = (kod) => {
  const live = byKod.get(String(kod));
  if (live?.length) return [...live].sort(better)[0];
  const viaSales = uidBySourceKod.get(String(kod));
  return viaSales ? userById.get(viaSales) : null;
};

// --- Resolve every sheet name --------------------------------------------
const created = new Map(); // key -> planned record-only profile
const resolutions = new Map(); // name|unit -> { uid?, plan?, how, label }
function resolve(name, group) {
  const unit = unitOf(group);
  const key = `${plain(name)}|${unit}`;
  if (resolutions.has(key)) return resolutions.get(key);
  let res;
  const live = findLive(name, unit);
  if (live?.user) res = { uid: live.user.uid, how: live.many ? "name (picked current profile)" : "name", label: `${live.user.daieId} ${live.user.name}` };
  else {
    const r = findRoster(name, unit);
    const viaKod = r ? profileForKod(r.daieId) : null;
    if (viaKod) res = { uid: viaKod.uid, how: `Perunding sheet Kod ${r.daieId}`, label: `${viaKod.daieId} ${viaKod.name}` };
    else if (r) {
      const ck = `kod:${r.daieId}`;
      if (!created.has(ck)) created.set(ck, { ref: db.collection("users").doc(), rec: r, nokod: false });
      res = { plan: created.get(ck), how: "new record-only (Perunding sheet)", label: `${r.daieId} ${r.name}` };
    } else {
      const slug = plain(name).replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
      const ck = `nokod:${slug}|${unit}`;
      if (!created.has(ck)) created.set(ck, { ref: db.collection("users").doc(), rec: { daieId: `NOKOD-${slug}`, name: name.toUpperCase(), unitId: unit, rank: "DM", sheetStatus: null }, nokod: true });
      res = { plan: created.get(ck), how: "new record-only (no Kod)", label: `NOKOD ${name}` };
    }
  }
  resolutions.set(key, res);
  return res;
}

const docs = [];
const uidOf = (res) => res.uid ?? res.plan.ref.id;
for (const w of sheet.wasitah) {
  const res = resolve(w.name, w.group);
  const months = { ...w.months };
  if (w.em) months[EM_MONTH] = (months[EM_MONTH] ?? 0) + w.em;
  for (const [mk, n] of Object.entries(months)) {
    if (!n) continue;
    docs.push({ res, data: { category: "pengurusan", subCategory: "berlian", amount: null, count: n, date: Timestamp.fromDate(new Date(`${mk}-15T00:00:00.000Z`)), sourceMonth: mk, sourceName: w.name, unitId: unitOf(w.group) } });
  }
}
for (const p of sheet.pusaka) {
  const res = resolve(p.name, p.group);
  docs.push({
    res,
    data: {
      category: "kesPusaka", subCategory: p.amount > BESAR_ABOVE ? "besar" : "kecil", amount: p.amount, count: null,
      date: Timestamp.fromDate(new Date(`${p.date}T00:00:00.000Z`)), sourceMonth: p.date.slice(0, 7), sourceName: p.name, sourceRef: p.quote,
      ...(p.note ? { sourceNote: p.note } : {}), unitId: unitOf(p.group),
    },
  });
}

// --- Report --------------------------------------------------------------
const sum = (cat, f) => docs.filter((d) => d.data.category === cat).reduce((t, d) => t + f(d.data), 0);
console.log(`Wasitah: ${docs.filter((d) => d.data.category === "pengurusan").length} entries, ${sum("pengurusan", (d) => d.count)} cases (sheet: ${sheet.wasitah.reduce((t, w) => t + Object.values(w.months).reduce((a, b) => a + b, 0) + w.em, 0)})`);
console.log(`Kes Pusaka: ${docs.filter((d) => d.data.category === "kesPusaka").length} cases, RM${sum("kesPusaka", (d) => d.amount).toLocaleString("en-MY")} · Besar ${docs.filter((d) => d.data.subCategory === "besar").length} · Kecil ${docs.filter((d) => d.data.subCategory === "kecil").length}`);
const byHow = {};
for (const r of resolutions.values()) byHow[r.how] = (byHow[r.how] ?? 0) + 1;
console.log("Names resolved:", byHow);
console.table([...resolutions.entries()].filter(([, r]) => r.how !== "name").map(([k, r]) => ({ sheet: k.split("|")[0].slice(0, 36), unit: k.split("|")[1], how: r.how, app: r.label.slice(0, 48) })));
const perUnit = {};
for (const d of docs) { const u = d.data.unitId ?? "?"; perUnit[u] = perUnit[u] ?? { wasitah: 0, pusakaRM: 0 }; if (d.data.category === "pengurusan") perUnit[u].wasitah += d.data.count; else perUnit[u].pusakaRM += d.data.amount; }
console.table(perUnit);
const existing = await db.collection("sales").where("source", "==", SOURCE).get();
console.log(`Existing docs with this source (deleted first): ${existing.size} · record-only profiles to create: ${created.size}`);

if (!APPLY) {
  console.log("\nDry run — nothing written. Re-run with --apply.");
  process.exit(0);
}

// --- Apply ---------------------------------------------------------------
// 1. Record-only profiles (uplines first: a Perunding-sheet person sits under their nearest ancestor with a profile).
const byRosterId = new Map(roster.map((r) => [r.rosterId, r]));
for (const c of created.values()) {
  let uplineId = null, lineagePath = [];
  if (!c.nokod) {
    let cur = c.rec.uplineRosterId ?? null;
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const r = byRosterId.get(cur);
      const up = r ? profileForKod(r.daieId) : null;
      if (up) { uplineId = up.uid; lineagePath = [...(up.lineagePath ?? []), up.uid]; break; }
      cur = r?.uplineRosterId ?? null;
    }
  }
  await c.ref.set({
    daieId: String(c.rec.daieId), name: c.rec.name, email: null, rank: c.rec.rank ?? "DM", unitId: c.rec.unitId, region: c.rec.region ?? "central",
    uplineId, lineagePath, structureType: "TS", subscriptionStatus: "active", isGroupAdmin: false, isLdpMember: false,
    dateLicensed: c.rec.dateLicensed ?? null, dateExpiry: c.rec.dateExpiry ?? null, dateJoined: c.rec.dateJoined ?? null, sheetStatus: c.rec.sheetStatus ?? null,
    recordOnly: true, ...(c.nokod ? { note: "No Kod: from the Wasitah/Pusaka sheet only, not on the Perunding sheet" } : {}),
    createdAt: FieldValue.serverTimestamp(),
  });
}
console.log(`Created ${created.size} record-only profiles.`);

// 2. Replace this source's docs.
const ops = [...existing.docs.map((d) => (b) => b.delete(d.ref)), ...docs.map((d) => (b) => b.set(db.collection("sales").doc(), { uid: uidOf(d.res), ...d.data, source: SOURCE, sourceDaieId: null, createdAt: FieldValue.serverTimestamp() }))];
for (let i = 0; i < ops.length; i += 400) {
  const batch = db.batch();
  for (const op of ops.slice(i, i + 400)) op(batch);
  await batch.commit();
}
console.log(`Deleted ${existing.size}, wrote ${docs.length}.`);
