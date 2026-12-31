import { test } from "node:test";
import assert from "node:assert/strict";
import { ReportsStore } from "../src/reports";
import { memoryDb, sqliteSql } from "./helpers";

const dev = (n: number): string => n.toString(16).padStart(2, "0").repeat(16);
const NOW = 1_000_000_000;

test("signalements : clés héritées ou types inconnus refusés, jamais d'erreur", async () => {
  const store = new ReportsStore(sqliteSql(memoryDb()));
  for (const stop of ["constructor", "__proto__", "prototype", "", "x".repeat(41)]) {
    assert.equal((await store.receive({ stop, kind: "lift", device: dev(1) }, "10.0.0.1", NOW)).status, 400, stop);
    assert.deepEqual(await store.forStop(stop, dev(1), NOW), []);
  }
  for (const kind of ["constructor", "toString", "__proto__", "inconnu"]) {
    assert.equal((await store.receive({ stop: "LAMEY_01", kind, device: dev(1) }, "10.0.0.1", NOW)).status, 400, kind);
  }
  // identifiant d'appareil invalide, vote inconnu
  assert.equal((await store.receive({ stop: "LAMEY_01", kind: "lift", device: "pas-un-hash" }, "10.0.0.1", NOW)).status, 400);
  assert.equal((await store.receive({ stop: "LAMEY_01", kind: "lift", device: dev(1), vote: "peut-être" }, "10.0.0.1", NOW)).status, 400);
});

test("un signalement devient visible à deux appareils, puis se règle", async () => {
  const store = new ReportsStore(sqliteSql(memoryDb()));
  const stop = "LAMEY_01";
  assert.equal((await store.receive({ stop, kind: "lift", device: dev(1) }, "10.0.0.1", NOW)).status, 200);
  // un seul appareil : visible seulement pour lui (mine)
  let items = await store.forStop(stop, dev(1), NOW);
  assert.deepEqual(items.map(r => ({ kind: r.kind, n: r.n, mine: r.mine, shown: r.shown })), [{ kind: "lift", n: 1, mine: true, shown: false }]);
  assert.deepEqual(await store.forStop(stop, dev(9), NOW), []);
  // deuxième appareil : confirmé, visible à tous
  assert.equal((await store.receive({ stop, kind: "lift", device: dev(2) }, "10.0.0.2", NOW)).status, 200);
  items = await store.forStop(stop, dev(3), NOW);
  assert.deepEqual(items.map(r => ({ kind: r.kind, mine: r.mine, n: r.n, shown: r.shown })), [{ kind: "lift", mine: false, n: 2, shown: true }]);
  // un même appareil ne compte qu'une fois, et change de camp sans s'additionner : plus qu'une voix, non confirmé
  assert.equal((await store.receive({ stop, kind: "lift", device: dev(1), vote: "no" }, "10.0.0.1", NOW)).status, 200);
  assert.deepEqual(await store.forStop(stop, dev(3), NOW), []); // les autres ne le voient plus
  items = await store.forStop(stop, dev(1), NOW); // son auteur le voit encore (mine)
  assert.deepEqual(items.map(r => ({ n: r.n, mine: r.mine, shown: r.shown })), [{ n: 1, mine: true, shown: false }]);
  // il faut deux « c'est réglé » de plus que de « toujours vrai » (1 pour, donc 3 contre) pour retirer
  for (const n of [4, 5, 6]) {
    await store.receive({ stop, kind: "lift", device: dev(n), vote: "no" }, "10.0.0.3", NOW);
  }
  assert.deepEqual(await store.forStop(stop, dev(7), NOW), []);
  // un vote « réglé » sur un signalement inconnu ne crée rien
  const before = store.status().recus;
  const r = await store.receive({ stop: "HOFER_13", kind: "crowd", device: dev(8), vote: "no" }, "10.0.0.4", NOW);
  assert.deepEqual(r, { status: 200, msg: "Rien à retirer" });
  assert.equal(store.status().recus, before);
});

test("durée de vie par type (bondé 30 min, écran 12 h, ascenseur 48 h) et limites d'envoi", async () => {
  const store = new ReportsStore(sqliteSql(memoryDb()));
  const stop = "HOFER_13";
  await store.receive({ stop, kind: "crowd", device: dev(8) }, "10.0.0.4", NOW);
  await store.receive({ stop, kind: "crowd", device: dev(2) }, "10.0.0.4", NOW);
  assert.equal((await store.forStop(stop, dev(8), NOW)).length, 1);
  assert.deepEqual(await store.forStop(stop, dev(8), NOW + 31 * 60_000), []);
  await store.receive({ stop, kind: "screen", device: dev(8) }, "10.0.0.4", NOW);
  await store.receive({ stop, kind: "screen", device: dev(2) }, "10.0.0.4", NOW);
  assert.equal((await store.forStop(stop, dev(8), NOW + 11 * 3600_000)).length, 1);
  assert.deepEqual(await store.forStop(stop, dev(8), NOW + 13 * 3600_000), []);
  await store.receive({ stop, kind: "lift", device: dev(8) }, "10.0.0.4", NOW);
  await store.receive({ stop, kind: "lift", device: dev(2) }, "10.0.0.4", NOW);
  assert.equal((await store.forStop(stop, dev(8), NOW + 47 * 3600_000)).length, 1);
  assert.deepEqual(await store.forStop(stop, dev(8), NOW + 49 * 3600_000), []);

  // 20 envois par heure et par appareil, 40 par adresse
  const limited = new ReportsStore(sqliteSql(memoryDb()));
  const t = 5_000_000;
  for (let i = 0; i < 20; i++) {
    assert.equal((await limited.receive({ stop: "STOP_" + i, kind: "lift", device: dev(1) }, "10.0.0.1", t + i)).status, 200, "envoi " + i);
  }
  assert.equal((await limited.receive({ stop: "STOP_20", kind: "lift", device: dev(1) }, "10.0.0.1", t + 30)).status, 429);
  // une heure plus tard, l'appareil peut de nouveau envoyer
  assert.equal((await limited.receive({ stop: "STOP_21", kind: "lift", device: dev(1) }, "10.0.0.1", t + 3_700_000)).status, 200);
  // 40 envois d'une même adresse (appareils différents) : le 41e est refusé
  const byIp = new ReportsStore(sqliteSql(memoryDb()));
  for (let i = 0; i < 40; i++) {
    assert.equal((await byIp.receive({ stop: "STOP_A", kind: "lift", device: dev(50 + i) }, "10.9.9.9", t + i)).status, 200, "envoi " + i);
  }
  assert.equal((await byIp.receive({ stop: "STOP_B", kind: "lift", device: dev(99) }, "10.9.9.9", t + 50)).status, 429);
  assert.equal((await byIp.receive({ stop: "STOP_B", kind: "lift", device: dev(99) }, "10.9.9.10", t + 50)).status, 200);
  assert.deepEqual(Object.keys(byIp.status()).sort(), ["arrets", "recus", "refuses"]);
});
