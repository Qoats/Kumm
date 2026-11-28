// Tracés des lignes CTS (trams et bus) depuis OpenStreetMap, pour que les véhicules suivent leur vraie trajectoire sur la carte.
// Utilisation : npm run build:shapes            (télécharge via Overpass et écrit data/shapes.json)
//               node scripts/build-shapes.mjs fichier.json   (à partir d'une réponse Overpass déjà téléchargée)
// Relancé chaque nuit par GitHub (.github/workflows/shapes.yml) : le fichier n'est réécrit que si les tracés ont changé,
// et un téléchargement incomplet est refusé (le fichier précédent est gardé).
import fs from "node:fs";
import path from "node:path";

const OUT = path.join(process.cwd(), "data", "shapes.json");
const QUERY = '[out:json][timeout:180];relation["type"="route"]["route"~"^(tram|bus)$"]["network"="Compagnie des Transports Strasbourgeois"](48.30,7.45,48.75,7.95);out geom;';
// Serveurs publics d'OpenStreetMap, essayés à tour de rôle. Ils tombent parfois en panne (502, 504) :
// on refait plusieurs tours espacés, et si aucun ne répond, on garde les tracés de la veille sans faire échouer le travail.
const SERVERS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
  "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];
const PAUSES_S = [0, 60, 180];
const TOLERANCE_M = 3;   // simplification du tracé : écart maximal toléré, en mètres

async function download() {
  for (const [round, pause] of PAUSES_S.entries()) {
    if (pause) { console.warn(`nouvel essai dans ${pause} s (tour ${round + 1}/${PAUSES_S.length})`); await new Promise((r) => setTimeout(r, pause * 1000)); }
    for (const url of SERVERS) {
      try {
        const r = await fetch(url, { method: "POST", body: new URLSearchParams({ data: QUERY }), headers: { "User-Agent": "Kumm (build-shapes)" }, signal: AbortSignal.timeout(240_000) });
        if (r.ok) return await r.json();
        console.warn(`${url} : HTTP ${r.status}`);
      } catch (e) { console.warn(`${url} : ${e.message}`); }
    }
  }
  console.log("::warning::Aucun serveur OpenStreetMap (Overpass) n'a répondu : les tracés actuels sont gardés, nouvel essai la nuit prochaine.");
  process.exit(0);
}

const R = 6371000, rad = d => (d * Math.PI) / 180;
const dist = (a, b) => Math.hypot(rad(b[1] - a[1]) * Math.cos(rad((a[0] + b[0]) / 2)), rad(b[0] - a[0])) * R;
const same = (a, b) => dist(a, b) < 2;

/**
 * Assemble les voies d'un itinéraire dans l'ordre de la relation, en retournant celles qui sont dans l'autre sens.
 * Un trou dans la relation (voie manquante dans OpenStreetMap) coupe l'itinéraire en morceaux : le relier par une ligne
 * droite faisait traverser la ville aux bus (ligne C1 : 6,9 km en diagonale). Entre deux morceaux, le serveur prend la route.
 */
const MAX_GAP_M = 40;
function stitch(ways) {
  const pieces = [];
  let line = [];
  for (const w of ways) {
    if (!line.length) { line = [...w]; continue; }
    const end = line[line.length - 1], start = line[0];
    if (same(end, w[0])) line.push(...w.slice(1));
    else if (same(end, w[w.length - 1])) line.push(...[...w].reverse().slice(1));
    else if (line.length === ways[0].length && same(start, w[0])) { line.reverse(); line.push(...w.slice(1)); }        // la 1re voie était à l'envers
    else if (line.length === ways[0].length && same(start, w[w.length - 1])) { line.reverse(); line.push(...[...w].reverse().slice(1)); }
    else {
      const fwd = dist(end, w[0]) <= dist(end, w[w.length - 1]), next = fwd ? w : [...w].reverse();
      if (dist(end, next[0]) <= MAX_GAP_M) line.push(...next);       // petit décalage entre deux voies : on continue
      else { pieces.push(line); line = [...next]; }                  // trou : nouveau morceau
    }
  }
  if (line.length) pieces.push(line);
  return pieces;
}

/** Douglas-Peucker (en mètres) */
function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop();
    let best = -1, bi = -1;
    const a = pts[i], b = pts[j], ab = dist(a, b);
    for (let k = i + 1; k < j; k++) {
      const ak = dist(a, pts[k]), bk = dist(b, pts[k]);
      const s = (ab + ak + bk) / 2, area = Math.sqrt(Math.max(0, s * (s - ab) * (s - ak) * (s - bk)));
      const d = ab > 0 ? (2 * area) / ab : ak;
      if (d > best) { best = d; bi = k; }
    }
    if (best > tol) { keep[bi] = 1; stack.push([i, bi], [bi, j]); }
  }
  return pts.filter((_, k) => keep[k]);
}

const src = process.argv[2] ? JSON.parse(fs.readFileSync(process.argv[2], "utf8")) : await download();
const lines = {};
let variants = 0, points = 0;
for (const rel of src.elements ?? []) {
  const ref = rel.tags?.ref;
  if (rel.type !== "relation" || !ref) continue;
  // voies parcourues (rôle vide) ; les quais et arrêts ont leur propre rôle
  const ways = (rel.members ?? []).filter(m => m.type === "way" && !m.role && m.geometry?.length >= 2).map(m => m.geometry.map(g => [g.lat, g.lon]));
  if (!ways.length) continue;
  for (const piece of stitch(ways)) {
    const shape = simplify(piece, TOLERANCE_M).map(([la, lo]) => [Math.round(la * 1e5) / 1e5, Math.round(lo * 1e5) / 1e5]);
    if (shape.length < 2) continue;
    (lines[ref] ??= []).push(shape);
    variants++; points += shape.length;
  }
}
// garde-fou : une réponse partielle d'Overpass ne doit pas effacer les tracés existants
const TRAMS = ["A", "B", "C", "D", "E", "F"];
const missing = TRAMS.filter(t => !lines[t]?.length);
if (Object.keys(lines).length < 30 || missing.length) {
  console.error(`Résultat incomplet (${Object.keys(lines).length} lignes${missing.length ? ", trams manquants : " + missing.join(" ") : ""}) : fichier inchangé.`);
  process.exit(1);
}
const summary = `${Object.keys(lines).length} lignes, ${variants} itinéraires, ${points} points`;
let previous = null;
try { previous = JSON.parse(fs.readFileSync(OUT, "utf8")); } catch { /* premier fichier */ }
const sorted = o => Object.fromEntries(Object.keys(o).sort().map(k => [k, o[k]]));
if (previous && JSON.stringify(sorted(previous.lines ?? {})) === JSON.stringify(sorted(lines))) {
  console.log(`${summary} : aucun changement, ${path.relative(process.cwd(), OUT)} inchangé.`);
} else {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ source: "© contributeurs OpenStreetMap (ODbL)", generated: new Date().toISOString().slice(0, 10), lines: sorted(lines) }));
  console.log(`${summary} → ${path.relative(process.cwd(), OUT)} mis à jour (${Math.round(fs.statSync(OUT).size / 1024)} Ko)`);
}

// François SIROUX
