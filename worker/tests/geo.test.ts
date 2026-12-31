import { test } from "node:test";
import assert from "node:assert/strict";
import type { Settings } from "../src/config";
import { geoUpstream } from "../src/geo";

const settings = (live: boolean): Settings => ({
  live,
  geoAddressBase: "https://data.geopf.fr/geocodage/search",
  geoWalkBase: "https://routing.openstreetmap.de/routed-foot/route/v1/foot",
  geoBikeBase: "https://routing.openstreetmap.de/routed-bike/route/v1/bike",
  transitBase: "https://api.transitous.org/api/v5/plan",
  weatherUrl: "https://api.open-meteo.com/v1/forecast?latitude=48.58",
}) as unknown as Settings;

const geo = (path: string, live = true) => geoUpstream(new URL("https://api.kumm.fr" + path), settings(live));

test("/geo/address : requête Géoplateforme bornée et favorisée sur Strasbourg", () => {
  const g = geo("/geo/address?q=" + encodeURIComponent("  place kléber  "));
  assert.ok(g);
  const u = new URL(g!.url);
  assert.equal(u.origin + u.pathname, "https://data.geopf.fr/geocodage/search");
  assert.equal(u.searchParams.get("q"), "place kléber");
  assert.equal(u.searchParams.get("limit"), "8");
  assert.equal(u.searchParams.get("autocomplete"), "1");
  assert.equal(u.searchParams.get("lat"), "48.5846");
  assert.equal(u.searchParams.get("lon"), "7.7507");
  assert.equal(g!.ttl, 3600);
  // trop court, ou tentative d'injection de paramètres : refusé
  assert.equal(geo("/geo/address?q=a"), null);
  assert.equal(geo("/geo/address?q=" + encodeURIComponent("x".repeat(300)))?.url.includes("x".repeat(101)), false);
});

test("/geo/transit : coordonnées et heure validées, realtimeMode OFF hors direct, profil fauteuil", () => {
  const base = "/geo/transit?from=48.58,7.75&to=48.59,7.76";
  const g = geo(base)!;
  const u = new URL(g.url);
  assert.equal(u.origin + u.pathname, "https://api.transitous.org/api/v5/plan");
  assert.equal(u.searchParams.get("fromPlace"), "48.58,7.75");
  assert.equal(u.searchParams.get("toPlace"), "48.59,7.76");
  assert.equal(u.searchParams.get("numItineraries"), "5");
  assert.equal(u.searchParams.get("language"), "fr");
  assert.equal(u.searchParams.get("realtimeMode"), null);
  assert.equal(u.searchParams.get("pedestrianProfile"), null);
  assert.equal(g.ttl, 60);

  const saved = new URL(geo(base, false)!.url);
  assert.equal(saved.searchParams.get("realtimeMode"), "OFF");

  const full = new URL(geo(base + "&time=2026-12-31T18:30:00%2B01:00&arrive=1&stepfree=1")!.url);
  assert.equal(full.searchParams.get("time"), "2026-12-31T18:30:00+01:00");
  assert.equal(full.searchParams.get("arriveBy"), "true");
  assert.equal(full.searchParams.get("pedestrianProfile"), "WHEELCHAIR");

  // paramètres invalides : refusés (aucune URL arbitraire relayée)
  assert.equal(geo("/geo/transit?from=pas-des-coordonnees&to=48.59,7.76"), null);
  assert.equal(geo(base + "&time=demain"), null);
  assert.equal(geo(base + "&arrive=1"), null); // arriver avant sans heure
  assert.equal(geo(base + "&time=2026-12-31T18:30:00%2B01:00&arrive=1")!.url.includes("arriveBy"), true);
});

test("/geo/weather, /geo/walk et /geo/bike : météo fixe, OSRM piéton sans alternative, vélo avec", () => {
  const w = geo("/geo/weather")!;
  assert.equal(w.url, "https://api.open-meteo.com/v1/forecast?latitude=48.58");
  assert.equal(w.ttl, 600);

  const walk = new URL(geo("/geo/walk?from=48.58,7.75&to=48.59,7.76")!.url);
  assert.equal(walk.origin + walk.pathname, "https://routing.openstreetmap.de/routed-foot/route/v1/foot/7.75,48.58;7.76,48.59");
  assert.equal(walk.searchParams.get("geometries"), "geojson");
  assert.equal(walk.searchParams.get("steps"), "true");
  assert.equal(walk.searchParams.get("alternatives"), "false");

  const bike = new URL(geo("/geo/bike?from=48.58,7.75&to=48.59,7.76")!.url);
  assert.equal(bike.origin + bike.pathname, "https://routing.openstreetmap.de/routed-bike/route/v1/bike/7.75,48.58;7.76,48.59");
  assert.equal(bike.searchParams.get("alternatives"), "true");

  assert.equal(geo("/geo/walk?from=48.58&to=48.59,7.76"), null);
  assert.equal(geo("/geo/bike?from=48.58,7.75&to=ille"), null);
  assert.equal(geo("/geo/inconnu?x=1"), null);
});
