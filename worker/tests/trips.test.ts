import { test } from "node:test";
import assert from "node:assert/strict";
import type { Course, Realtime } from "../src/realtime";
import { tripAt, tripById } from "../src/trips";

const T = Date.parse("2026-12-31T21:00:00+01:00");

function course(id: string, line: string, dest: string, calls: [code: string, name: string, dep: number][]): Course {
  return { id, line, dest, realTime: true, mode: "tram", calls: calls.map(([code, name, dep]) => ({ code, name, arr: dep, dep })) };
}

const rt = {
  courses: [
    course("c1", "A", "Illkirch", [["HOMF_04", "Homme de Fer", T + 60_000], ["MSCHO_04", "Martin Schongauer", T + 5 * 60_000], ["TERM_01", "Illkirch", T + 15 * 60_000]]),
    course("c2", "A", "Hautepierre", [["HOMF_04", "Homme de Fer", T + 3 * 60_000], ["TERM_02", "Hautepierre", T + 12 * 60_000]]),
    course("c3", "40", "Unterelsau", [["MSCHO_04", "Martin Schongauer", T + 2 * 60_000], ["TERM_03", "Unterelsau", T + 14 * 60_000]]),
  ],
  stopPos: new Map([
    ["HOMF_04", { lat: 48.583, lon: 7.745 }],
    ["MSCHO_04", { lat: 48.59, lon: 7.75 }],
    ["TERM_01", { lat: 48.52, lon: 7.77 }],
    ["TERM_02", { lat: 48.60, lon: 7.72 }],
  ]),
} as unknown as Realtime;

test("tripById : détail complet d'une course, sans les arrêts sans position", () => {
  const d = tripById(rt, "c1")!;
  assert.equal(d.id, "c1");
  assert.equal(d.line, "A");
  assert.equal(d.mode, "tram");
  assert.ok(d.n.length > 0);
  assert.equal(d.calls.length, 3);
  assert.deepEqual(d.calls[0], { code: "HOMF_04", name: "Homme de Fer", lat: 48.583, lon: 7.745, arr: T + 60_000, dep: T + 60_000 });
  assert.deepEqual(tripById(rt, "inconnu"), null);
});

test("tripAt : prochaine course de la ligne à l'arrêt, direction par destination ou par arrêt de descente", () => {
  // sans direction : la course la plus proche (c1, départ à T+1 min)
  const a = tripAt(rt, "Homme de Fer", "A", "", "", 0, undefined, undefined, T)!;
  assert.equal(a.id, "c1");
  assert.equal(a.board, 0);
  assert.equal(a.alight, undefined);
  // direction par destination : Hautepierre → c2
  const b = tripAt(rt, "Homme de Fer", "A", "Hautepierre", "", 0, undefined, undefined, T)!;
  assert.equal(b.id, "c2");
  // par arrêt de descente : les courses qui passent ensuite à Martin Schongauer (c1 seulement)
  const c = tripAt(rt, "Homme de Fer", "A", "", "Martin Schongauer", 0, undefined, undefined, T)!;
  assert.equal(c.id, "c1");
  assert.equal(c.board, 0);
  assert.equal(c.alight, 1);
  // après une heure donnée : c1 est passée, c2 est la suivante
  const later = tripAt(rt, "Homme de Fer", "A", "", "", T + 2 * 60_000, undefined, undefined, T)!;
  assert.equal(later.id, "c2");
  // on ne monte pas à un terminus (dernier arrêt de la course)
  assert.equal(tripAt(rt, "Illkirch", "A", "", "", 0, undefined, undefined, T), null);
  // dans le sens Illkirch, la course c1 passe par Martin Schongauer après Homme de Fer : on peut y monter
  const mid = tripAt(rt, "Martin Schongauer", "A", "Illkirch", "", 0, undefined, undefined, T)!;
  assert.equal(mid.id, "c1");
  assert.equal(mid.board, 1);
  // descente demandée incohérente (arrêt déjà passé ou inconnu) : aucune course
  assert.equal(tripAt(rt, "Homme de Fer", "A", "", "Wacken", 0, undefined, undefined, T), null);
  // arrêt reconnu par sa position (calculateur d'itinéraire écrit autrement), à moins de 200 m
  const byPos = tripAt(rt, "un autre nom", "40", "", "", 0, { lat: 48.5901, lon: 7.7501 }, undefined, T)!;
  assert.equal(byPos.id, "c3");
  assert.equal(byPos.board, 0);
  // ligne inconnue
  assert.equal(tripAt(rt, "Homme de Fer", "Z", "", "", 0, undefined, undefined, T), null);
});
