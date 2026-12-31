import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeGbfs, occupationOf, parkingsRelais, velhop } from "../src/poi";
import type { Settings } from "../src/config";
import type { CtsClient } from "../src/cts";

const NOW = Date.parse("2026-12-31T12:00:00+01:00");
const settings = {
  live: true, geoUserAgent: "test", velhopInfo: "https://info", velhopStatus: "https://status",
  occupationUrl: "https://occ", root: "https://root", base: "https://base", requestor: "kumm", traffic: true, token: "x",
} as unknown as Settings;

test("mergeGbfs : disponibilités fraîches, statuts booléens ou numériques, stations sans données", () => {
  const info = { data: { stations: [
    { station_id: "123", name: "Gare", lat: 48.58, lon: 7.73 },
    { station_id: "124", name: "Homme de Fer", lat: "48.5835", lon: "7.7455" },
    { station_id: "125", name: "Périmée", lat: 48.59, lon: 7.75 },
    { station_id: "126", name: "Sans position" },
  ] } };
  const status = { data: { stations: [
    { station_id: "123", num_bikes_available: 3, num_docks_available: 12, is_renting: 1, is_returning: 1, last_reported: NOW / 1000 - 60 },
    { station_id: "124", num_bikes_available: 0, num_docks_available: 0, is_renting: 0, is_returning: 1, last_reported: NOW / 1000 - 60 }, // location fermée
    { station_id: "125", num_bikes_available: 5, num_docks_available: 6, is_renting: true, is_returning: true, last_reported: NOW / 1000 - 20 * 60 }, // trop ancien
  ] } };
  const items = mergeGbfs(info, status, NOW);
  assert.equal(items.length, 3);
  assert.deepEqual(items[0], {
    id: "velhop-123", name: "Gare", lat: 48.58, lon: 7.73, count: [3, 12],
    info: "3 vélos disponibles · 12 places libres", updatedAt: (NOW / 1000 - 60) * 1000, source: "velhop",
  });
  // is_renting = 0 : vélos non louables, places libres affichées
  assert.deepEqual(items[1].count, undefined);
  assert.equal(items[1].info, "0 place libre");
  assert.equal(items[1].lat, 48.5835);
  // données de disponibilité trop anciennes : rien d'affiché
  assert.equal(items[2].info, undefined);
  assert.equal(items[2].count, undefined);
  // sans flux de statut, le catalogue reste servi
  const only = mergeGbfs(info, null, NOW);
  assert.equal(only.length, 3);
  assert.equal(only[0].info, undefined);
  assert.deepEqual(mergeGbfs({}, status, NOW), []);
});

test("occupationOf : rapprochement par nom (accents, casse, espaces)", () => {
  const records = { results: [
    { nom: "P+R Ducs d'Alsace", libre: "200", total: 625 },
    { name: "PARKING BAGGERSEE", libre: 65, total: 460 },
    { nom: "Parc des Romains", libre: 10.5, total: "324" },
    { nom: "Rotonde - occasionnels", libre: 44, total: 450 },
    { nom: "Inconnu", libre: 5, total: 10 },
    { nom: "Sans places", total: 10 },
  ] };
  const occ = occupationOf(records);
  assert.deepEqual([...occ.keys()], ["pr-ducs", "pr-baggersee", "pr-romains", "pr-rotonde"]);
  assert.deepEqual(occ.get("pr-ducs"), { free: 200, total: 625 });
  assert.deepEqual(occ.get("pr-romains"), { free: 10.5, total: 324 });
  // tableau direct accepté aussi
  assert.equal(occupationOf([{ nom: "Elsau", libre: 3, total: 220 }]).get("pr-elsau")?.free, 3);
  assert.equal(occupationOf({}).size, 0);
});

test("parkingsRelais : occupation CTS prioritaire, complétée par l'Eurométropole", async () => {
  const now = Date.now();
  const ctsBody = JSON.stringify({ ParkAndRide: [
    { Designation: "Ducs d'Alsace", AvailableParkingSpots: 120, TotalParkingSpots: 600, Open: true, LastUpdate: new Date(now - 60_000).toISOString() },
    { Designation: "Rotonde occasionnels", AvailableParkingSpots: 30, TotalParkingSpots: 450, Open: true, LastUpdate: new Date(now - 60_000).toISOString() },
    { Designation: "Elsau", AvailableParkingSpots: 10, TotalParkingSpots: 220, Open: false, LastUpdate: new Date(now - 60_000).toISOString() },
    { Designation: "Baggersee", AvailableParkingSpots: 1, TotalParkingSpots: 460, Open: true, LastUpdate: new Date(now - 30 * 60_000).toISOString() }, // trop ancien
    { Designation: "Inconnu", AvailableParkingSpots: 1, TotalParkingSpots: 2, Open: true, LastUpdate: new Date(now - 60_000).toISOString() },
  ] });
  const cts = { fetchCts: async (name: string) => { assert.equal(name, "cts/park-and-ride"); return { status: 200, type: "application/json", body: ctsBody }; } } as unknown as CtsClient;
  const eurometropole = { results: [
    { nom: "Baggersee", libre: 65, total: 460 },
    { nom: "Rives de l'Aar", libre: 100, total: 456 },
    { nom: "Ducs d'Alsace", libre: 999, total: 600 }, // déjà fourni par la CTS : ignoré
  ] };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    assert.equal(String(input), "https://occ");
    return new Response(JSON.stringify(eurometropole), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const items = await parkingsRelais(settings, cts);
    assert.equal(items.length, 12);
    const byId = new Map(items.map(p => [p.id, p]));
    assert.equal(byId.get("pr-ducs")?.info, "120 places libres sur 600");
    assert.equal(byId.get("pr-ducs")?.source, "cts");
    assert.deepEqual(byId.get("pr-ducs")?.count, [120, 480]);
    assert.equal(byId.get("pr-rotonde")?.info, "30 places libres sur 450 · Stationnement occasionnel");
    assert.equal(byId.get("pr-elsau")?.info, "Fermé");
    assert.deepEqual(byId.get("pr-elsau")?.count, undefined);
    // complété par l'open data (source différente, pas de mention occasionnel)
    assert.equal(byId.get("pr-baggersee")?.info, "65 places libres sur 460");
    assert.equal(byId.get("pr-baggersee")?.source, "eurometropole");
    assert.equal(byId.get("pr-rives")?.source, "eurometropole");
    // les autres gardent leur capacité par défaut
    assert.match(byId.get("pr-hoenheim")!.info!, /^Capacité : 340 places/);
    assert.equal(byId.get("pr-hoenheim")?.count, undefined);
    assert.equal(byId.get("pr-hoenheim")?.lat, 48.62788850674);
  } finally { globalThis.fetch = originalFetch; }
});

test("velhop : catalogue + statut GBFS via fetch", async () => {
  const now = Date.now();
  const info = { data: { stations: [{ station_id: "7", name: "Station 7", lat: 48.58, lon: 7.75 }] } };
  const status = { data: { stations: [{ station_id: "7", num_bikes_available: 4, num_docks_available: 8, is_renting: 1, is_returning: 1, last_reported: now / 1000 }] } };
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = String(input); calls.push(u);
    const body = u === "https://info" ? info : status;
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  try {
    const items = await velhop(settings);
    assert.equal(items.length, 1);
    assert.deepEqual(items[0].count, [4, 8]);
    assert.equal(items[0].info, "4 vélos disponibles · 8 places libres");
    assert.deepEqual(calls.sort(), ["https://info", "https://status"]);
  } finally { globalThis.fetch = originalFetch; }
});
