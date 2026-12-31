// Signalements des voyageurs : clés dangereuses, confirmation à deux appareils, résolution et expiration.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

// État isolé : le module lit STATE_DIR au chargement (et n'écrit qu'après un signalement accepté).
const state = mkdtempSync(path.join(os.tmpdir(), "kumm-reports-"));
process.env.STATE_DIR = state;
const { receiveReport, reportsFor } = await import("../server/reports.ts");

test.after(() => rmSync(state, { recursive: true, force: true }));

const dev = (n) => n.toString(16).padStart(2, "0").repeat(16);
const NOW = 1_000_000_000;

test("un arrêt ou un type nommé comme une clé héritée est refusé, jamais une erreur serveur", () => {
  for (const stop of ["constructor", "__proto__", "prototype"]) {
    assert.equal(receiveReport({ stop, kind: "lift", device: dev(1) }, "10.0.0.1", NOW).status, 400, stop);
    assert.deepEqual(reportsFor(stop, dev(1), NOW), []);
  }
  for (const kind of ["constructor", "toString", "__proto__", "inconnu"]) {
    assert.equal(receiveReport({ stop: "LAMEY_01", kind, device: dev(1) }, "10.0.0.1", NOW).status, 400, kind);
  }
});

test("un signalement devient visible à deux appareils, puis se règle", () => {
  const stop = "LAMEY_01";
  assert.equal(receiveReport({ stop, kind: "lift", device: dev(1) }, "10.0.0.1", NOW).status, 200);
  assert.equal(receiveReport({ stop, kind: "lift", device: dev(2) }, "10.0.0.2", NOW).status, 200);
  const shown = reportsFor(stop, dev(3), NOW).find(r => r.kind === "lift");
  assert.deepEqual({ mine: shown.mine, n: shown.n, shown: shown.shown }, { mine: false, n: 2, shown: true });
  // il faut deux « c'est réglé » de plus que de « toujours vrai » (2 pour, donc 4 contre)
  for (const n of [3, 4, 5, 6]) {
    assert.equal(receiveReport({ stop, kind: "lift", device: dev(n), vote: "no" }, "10.0.0.3", NOW).status, 200);
  }
  assert.deepEqual(reportsFor(stop, dev(7), NOW), []);
});

test("un véhicule bondé s'efface seul après 30 minutes", () => {
  const stop = "HOFER_13";
  assert.equal(receiveReport({ stop, kind: "crowd", device: dev(8) }, "10.0.0.4", NOW).status, 200);
  assert.equal(reportsFor(stop, dev(8), NOW).length, 1);
  assert.deepEqual(reportsFor(stop, dev(8), NOW + 31 * 60_000), []);
});
