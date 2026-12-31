import { test } from "node:test";
import assert from "node:assert/strict";
import { group, poiNumbers, widgetData } from "../src/widgets";
import { parseEstimatedTimetable, Realtime } from "../src/realtime";
import type { TrafficMessage } from "../src/messages";
import { BASE_T, STOP_POINTS, TIMETABLE } from "./helpers";

function relayAt(base: number): Realtime {
  const rt = new Realtime(30, 120);
  rt.setStopIndex(STOP_POINTS);
  rt.applyParsed(parseEstimatedTimetable(TIMETABLE), base);
  return rt;
}

const body = async (p: Promise<{ status: number; body: string }>): Promise<{ status: number; body: any }> => {
  const r = await p;
  return { status: r.status, body: JSON.parse(r.body) };
};

test("group : par ligne et destination, 3 horaires, passages supprimés à part", () => {
  const visits = [
    { line: "A", dest: "Illkirch", time: 300, rt: true, stopName: "X" },
    { line: "A", dest: "Illkirch", time: 100, rt: false, stopName: "X" },
    { line: "A", dest: "Illkirch", time: 200, rt: true, stopName: "X" },
    { line: "A", dest: "Illkirch", time: 250, rt: true, cancelled: true, stopName: "X" },
    { line: "A", dest: "Illkirch", time: 400, rt: true, stopName: "X" },
    { line: "B", dest: "Wacken", time: 50, rt: false, stopName: "X" },
    { line: "C", dest: "Neudorf", time: 10, rt: false, cancelled: true, stopName: "X" },
  ];
  const g = group(visits);
  assert.equal(g.length, 2);
  assert.deepEqual(g[0], { l: "B", d: "Wacken", t: [50], rt: false });
  assert.deepEqual(g[1], { l: "A", d: "Illkirch", t: [100, 200, 300], rt: true, x: [250] });
  // max
  assert.equal(group(visits, 1).length, 1);
  assert.equal(visits[0].time, 300); // l'entrée n'est pas triée sur place
});

test("poiNumbers : textes Vélhop et P+R", () => {
  assert.deepEqual(poiNumbers("velhop-123", "3 vélos disponibles · 2 places libres"), { velos: 3, places: 2 });
  assert.deepEqual(poiNumbers("velhop-9", "1 vélo disponible · 14 places libres"), { velos: 1, places: 14 });
  assert.deepEqual(poiNumbers("velhop-9", ""), { velos: null, places: null });
  assert.deepEqual(poiNumbers("pr-ducs", "200 places libres sur 625"), { libres: 200, total: 625 });
  assert.deepEqual(poiNumbers("pr-ducs", "Capacité : 600 places · Disponibilité inconnue"), { libres: null, total: null });
  assert.deepEqual(poiNumbers("pr-ducs", "600 places"), { libres: null, total: 600 });
  assert.deepEqual(poiNumbers("pr-ducs", "Fermé"), { libres: null, total: null });
});

test("widgetData stop : passages du relais, filtres only et direction", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: BASE_T });
  const rt = relayAt(BASE_T);
  // « Homme de Fer » : codes 412D et 412A → 4 passages à venir
  const all = await body(widgetData("stop", new URL("https://relay.internal/widget/stop?refs=412D,412A"), rt, true, async () => [], async () => []));
  assert.equal(all.status, 200);
  assert.equal(all.body.now > 0, true);
  // la course C annulée n'a plus de passage : sa direction n'apparaît pas
  assert.deepEqual(all.body.deps.map((d: any) => [d.l, d.d, d.t.length]), [["A", "Illkirch", 1], ["B", "Wacken", 1], ["40", "Unterelsau", 1]]);
  assert.equal(all.body.scheduled, false);
  // Une seule direction demandée
  const only = await body(widgetData("stop", new URL("https://relay.internal/widget/stop?refs=412D,412A&only=" + encodeURIComponent("A|Illkirch")), rt, true, async () => [], async () => []));
  assert.deepEqual(only.body.deps.map((d: any) => d.l), ["A"]);
  // code logique « 412 » : mêmes quais
  const logical = await body(widgetData("stop", new URL("https://relay.internal/widget/stop?refs=412"), rt, true, async () => [], async () => []));
  assert.deepEqual(logical.body.deps.map((d: any) => d.l), ["A", "B", "40"]);
  // photo trop ancienne : 503
  const staleRt = relayAt(BASE_T - 10 * 60_000);
  const stale = await widgetData("stop", new URL("https://relay.internal/widget/stop?refs=412"), staleRt, true, async () => [], async () => []);
  assert.equal(stale.status, 503);
  // sans refs : liste vide
  const none = await body(widgetData("stop", new URL("https://relay.internal/widget/stop"), rt, true, async () => [], async () => []));
  assert.deepEqual(none.body.deps, []);
});

test("widgetData nearby : arrêt le plus proche, position hors Eurométropole refusée", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: BASE_T });
  const rt = relayAt(BASE_T);
  const near = await body(widgetData("nearby", new URL("https://relay.internal/widget/nearby?lat=48.5832&lon=7.7452"), rt, true, async () => [], async () => []));
  assert.equal(near.status, 200);
  assert.equal(near.body.name, "Homme de Fer");
  assert.ok(near.body.dist < 100);
  assert.deepEqual(near.body.deps.map((d: any) => d.l), ["A", "B", "40"]);
  const far = await widgetData("nearby", new URL("https://relay.internal/widget/nearby?lat=43.6&lon=1.44"), rt, true, async () => [], async () => []);
  assert.equal(far.status, 400);
  // hors mode direct : réponse vide
  const off = await body(widgetData("nearby", new URL("https://relay.internal/widget/nearby?lat=48.5832&lon=7.7452"), rt, false, async () => [], async () => []));
  assert.deepEqual(off.body.deps, []);
});

test("widgetData traffic et poi", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: BASE_T });
  const rt = relayAt(BASE_T);
  const msgs: TrafficMessage[] = [
    { id: "1", channel: "works", lines: ["A"], title: "Travaux A", period: "janvier", text: "" },
    { id: "2", channel: "disruption", lines: ["A", "C"], title: "Panne", period: "", text: "" },
    { id: "3", channel: "disruption", lines: ["B"], title: "Autre", period: "", text: "" },
  ];
  const tr = await body(widgetData("traffic", new URL("https://relay.internal/widget/traffic?lines=A,C"), rt, true, async () => msgs, async () => []));
  assert.equal(tr.body.n, 2);
  assert.deepEqual(tr.body.items, [
    { t: "Panne", l: ["A", "C"], c: "disruption", p: "" },
    { t: "Travaux A", l: ["A"], c: "works", p: "janvier" },
  ]);
  const star = await body(widgetData("traffic", new URL("https://relay.internal/widget/traffic?lines=*"), rt, true, async () => msgs, async () => []));
  assert.equal(star.body.n, 3);

  const pois = async (kind: "velhop" | "pr") => kind === "velhop"
    ? [{ id: "velhop-9", name: "Gare", info: "3 vélos disponibles · 2 places libres" }]
    : [{ id: "pr-ducs", name: "P+R Ducs d'Alsace", info: "200 places libres sur 625" }];
  const vel = await body(widgetData("poi", new URL("https://relay.internal/widget/poi?id=velhop-9"), rt, true, async () => msgs, pois));
  assert.deepEqual(vel.body, { now: vel.body.now, name: "Gare", kind: "velhop", velos: 3, places: 2 });
  const pr = await body(widgetData("poi", new URL("https://relay.internal/widget/poi?id=pr-ducs"), rt, true, async () => msgs, pois));
  assert.deepEqual(pr.body, { now: pr.body.now, name: "P+R Ducs d'Alsace", kind: "pr", libres: 200, total: 625 });
  assert.equal((await widgetData("poi", new URL("https://relay.internal/widget/poi?id=autre"), rt, true, async () => msgs, pois)).status, 404);
  assert.equal((await widgetData("poi", new URL("https://relay.internal/widget/poi?id=velhop-000"), rt, true, async () => msgs, pois)).status, 404);
  assert.equal((await widgetData("inconnu", new URL("https://relay.internal/widget/inconnu"), rt, true, async () => msgs, pois)).status, 404);
});
