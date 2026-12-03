import { AUTONOMOUS, LOCAL_STATUS, STATIC_SITE } from "./local";
import type { Departure, Place, Poi, Stop, StopDeparture } from "../../shared/types";
import { CONTREMARQUE_TER, TER_STATIONS_EMS } from "../../shared/ter";
import type { PlannedDeparture } from "./api";
import type { TrainDeparture } from "../../shared/ter";
import { CONFIG, ONLINE_SERVICES, VERSION } from "./config";
import { ALL_LINES, COLORS, DIRS, TRAMS, isHub, lineText, MESSAGES, MSG_STATE, hasAlert, isElevatorMsg, messagesForStop, stopLabel, isTram, kindOfStop, lineKind, lineLabel, messagesFor } from "./data";
import type { TrafficMsg } from "./data";
import { KINDS, LAYERS } from "./kinds";
import { bundledStopCounts } from "./map-stops";
import { ACCENTS, ACCENT_TOKENS, THEMES, THEME_TOKENS, UIS, accentLabel } from "./themes";
import type { Accent, Theme, Tokens, Ui } from "./themes";
import { CTS_APP_ANDROID, CTS_APP_IOS, CTS_CONTACT, CTS_FAQ, CTS_OBJETS_TROUVES, KUMM_CONTACT, isIOS } from "./links";
import type { Layer } from "./kinds";
import { markerIcon } from "./markers";
import { ic, type IconName } from "./icons";
import { POIS, S, STOPS, USER, mins, render, stopById } from "./store";
import type { PlaceKey } from "./store";
import { commuteTo } from "./commute";
import { HOUSES, TOWN } from "./illus";
import { rainText, weather } from "./weather";
import { FORECASTS, LINE_ROUTES, REPORTS, STATS, debug, ensureStats, lastCtsDepartureUpdate, nextDepartures, quayOf } from "./api";
import type { LineRoute, LineStats, NetStats, Punct } from "./api";
import { stopKey } from "./network";
import { fmtDist, fmtDur, haversine, walkMin } from "./geo";
import { hm, minutes } from "./transit";
import type { JLeg, Journey } from "./transit";
import { TRIP, tripReady, whenResetAt } from "./trip";
import type { PlanCtx } from "./trip";
import type { LL } from "./geo";
import { esc, fold } from "./util";
import { VEHICLES, followInfo, serverNow } from "./vehicles";
import { NATIVE, PUSH_READY, arrivalKey, arrivals } from "./alerts";

/* ============ COMPOSANTS ============ */
/** Pastille d'une ligne ; alert : petit « ! » posé sur le coin (le texte à côté reste aligné avec les autres tuiles) */
export const lineChip = (l: string, sm = false, alert = false): string => {
  const name = lineLabel(l);
  return `<span class="ln ${sm ? "sm" : ""}" style="background:${COLORS[name] ?? COLORS[l] ?? "#777"};color:${lineText(COLORS[name] ? name : l)}">${esc(name)}${alert ? '<span class="al" aria-label="Perturbation">!</span>' : ""}</span>`;
};
const chipAlert = (l: string): string =>
  `<button class="ln" data-line="${esc(l)}" style="background:${COLORS[l] ?? "#777"};color:${lineText(l)}">${esc(l)}${hasAlert(l) ? '<span class="al" style="color:#fff">!</span>' : ""}</button>`;
const live = '<span class="live"></span>';
const liveDeparture = (d: Departure, t: number): boolean => AUTONOMOUS ? d.liveTimes?.includes(t) === true : CONFIG.CTS_REALTIME;
const CTS_UPDATED = new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short", timeZone: "Europe/Paris" });
/** Ordre des lignes : trams (A à F), lignes G et H, lignes à lettre et numéro (C1, L1…), puis bus par numéro */
const lineOrder = (l: string): string =>
  /^[A-F]$/.test(l) ? "0" + l : /^[GH]$/.test(l) ? "1" + l : /^[A-Z]+\d+$/.test(l) ? "2" + l.replace(/\d+/, d => d.padStart(4, "0")) : /^\d+$/.test(l) ? "3" + l.padStart(4, "0") : "4" + l;
/** Toutes les lignes du réseau : celles qui desservent les arrêts connus (la liste fixe ALL_LINES tant qu'ils ne sont pas chargés) */
export function networkLines(): string[] {
  const set = new Set<string>(ALL_LINES);
  for (const st of STOPS) for (const l of st.lines) { const n = lineLabel(l); if (lineKind(l) !== "ter" && n.length <= 5) set.add(n); }
  return [...set].sort((a, b) => lineOrder(a).localeCompare(lineOrder(b)));
}
/** Terminus d'une ligne : ceux publiés par la CTS, sinon les destinations des véhicules en circulation */
const dirs = (l: string): [string, string] => {
  if (DIRS[l]) return DIRS[l];
  const d = [...new Set([...VEHICLES.values()].filter(v => v.line === l).map(v => v.dest))].sort((a, b) => a.localeCompare(b, "fr"));
  return d.length ? [d[0], d[1] ?? d[0]] : ["", ""];
};
const dirText = (l: string): string => { const d = dirs(l); return d[0] + (d[0] !== d[1] ? " ⇄ " + d[1] : ""); };
/** Date et heure à Strasbourg ; 04h00 et 02h00 sont le début et la fin de journée de service de la CTS : on n'affiche alors que la date */
function moment(iso?: string): { day: string; hm: string; today: boolean; dayOnly: boolean } | null {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return null;
  const tz = { timeZone: "Europe/Paris" } as const;
  const day = d.toLocaleDateString("fr-FR", { ...tz, day: "2-digit", month: "2-digit" });
  const hm = d.toLocaleTimeString("fr-FR", { ...tz, hour: "2-digit", minute: "2-digit" }).replace(":", "h");
  return { day, hm, today: day === new Date().toLocaleDateString("fr-FR", { ...tz, day: "2-digit", month: "2-digit" }), dayOnly: hm === "04h00" || hm === "02h00" };
}
/** « 15h49 », « le 21/10 à 15h49 » ou « le 21/10 » */
const at = (t: NonNullable<ReturnType<typeof moment>>): string => (t.dayOnly ? `le ${t.day}` : t.today ? t.hm : `le ${t.day} à ${t.hm}`);

/** Heures d'une info trafic : début précis d'un incident et dernière mise à jour */
function msgTimes(m: TrafficMsg): string {
  const start = moment(m.start), upd = moment(m.updated);
  const parts: string[] = [];
  if (m.channel === "disruption" && start) parts.push(`Depuis ${at(start)}`);
  if (upd && (m.channel !== "disruption" || !start || Date.parse(m.updated!) - Date.parse(m.start!) > 60_000)) {
    parts.push(`${m.channel === "disruption" ? "mis à jour" : "Publié"} ${upd.today && !upd.dayOnly ? "à " : ""}${at(upd)}`);
  }
  return parts.join(" · ");
}

/** Une info trafic de la CTS : lignes, titre, heures, période, et le détail repliable */
const msgCard = (m: TrafficMsg, withLines = true): string =>
  `<div class="box" style="display:block;margin-bottom:10px${m.channel === "disruption" ? ";border-color:#E8402F" : ""}">
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">${m.channel === "disruption" ? '<span class="warn">!</span>' : ""}${withLines ? m.lines.slice(0, 8).map(l => lineChip(l, true)).join("") : ""}<b>${esc(m.title)}</b></div>
    ${msgTimes(m) ? `<small style="display:block;margin-top:4px;font-weight:600">${esc(msgTimes(m))}</small>` : ""}
    <small class="src">Source : CTS Open Data${Number.isFinite(Date.parse(m.updated ?? "")) ? ` · Mis à jour le ${CTS_UPDATED.format(Date.parse(m.updated!))}` : ""}</small>
    ${m.period ? `<small style="color:var(--mute);display:block;margin-top:2px">${esc(m.period)}</small>` : ""}
    ${m.text ? `<details style="margin-top:6px"><summary style="color:var(--mute);cursor:pointer">Détails</summary><p style="white-space:pre-line;margin:8px 0 0">${esc(m.text)}</p></details>` : ""}
  </div>`;

/** Résumé de l'accueil : les deux premières infos trafic (incidents d'abord) */
const pinIcon = (): string => ic("pin", 'width="22" height="22" fill="none" stroke="var(--accent)" stroke-width="2"');

/** En-tête de l'accueil : date, salutation, raccourcis, puis la recherche */
export function header(): string {
  const h = new Date().getHours();
  // forme « Alsace » : on salue en alsacien (bonjour le matin, salut la journée, bonsoir)
  const hello = ELSASS() ? (h >= 5 && h < 11 ? "Güete Morje" : h >= 11 && h < 18 ? "Salü" : "Güete Owe") + ' <em>!</em>'
    : h < 5 ? "Bonne nuit" : h < 12 ? "Bonjour" : h < 18 ? "Bon après-midi" : "Bonsoir";
  const date = new Date().toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
  return `<header class="thead">
    <div class="top">
      <div><small>${esc(date.charAt(0).toUpperCase() + date.slice(1))}${wxLine()}</small><h1>${hello}</h1></div>
      <span class="ic">${AUTONOMOUS ? ONLINE_SERVICES ? `<button data-act="msgs" aria-label="Infos trafic">${ic("mail")}</button>` : "" : `<button data-act="msgs" aria-label="Messages">${ic("mail")}</button>`}<button data-act="prefs" aria-label="Réglages">${ic("sliders")}</button><button data-act="account" aria-label="Compte">${ic("user")}</button></span>
    </div>
  </header>`;
}

/** Forme « Alsace » : dessins, salutations et petites phrases en alsacien */
const ELSASS = (): boolean => S.prefs.ui === "elsass";

/** « · 12° · Pluie vers 15:30 » dans l'en-tête de l'accueil */
function wxLine(): string {
  const w = weather(() => { if (S.tab === "home" && !S.overlay) render(); });
  if (!w) return "";
  const r = rainText(w);
  return ` · ${w.temp}°${r ? ` · <span class="wxr">${esc(r)}</span>` : ""}`;
}

export function bar(title: string, back?: string): string {
  return `<div class="bar"><button data-act="${back ?? "closeOverlay"}" aria-label="Retour">${ic("back")}</button><h1 class="bt" id="ovtitle">${esc(title)}</h1>${ELSASS() ? HOUSES : ""}</div>`;
}

/* ============ ÉCRANS ============ */
/** Tuile Vélhop : la station choisie (appui long sur la tuile), sinon la plus proche, et ses vélos disponibles */
function bikeTile(): string {
  const chosen = S.bikeStation ? POIS.find(p => p.id === S.bikeStation && p.kind === "velhop") : undefined;
  const st = chosen ? { p: chosen, d: haversine(USER, chosen) }
    : POIS.filter(p => p.kind === "velhop").map(p => ({ p, d: haversine(USER, p) })).sort((a, b) => a.d - b.d)[0];
  const n = st?.p.info?.match(/(\d+)\s*vélo/i)?.[1];
  return `<button class="tile tile-bike" data-act="mapBikes" data-hold="bikepick"><h2>${ic("bike")}Vélhop${chosen ? ` ${ic("star")}` : ""}</h2>${n !== undefined
    ? `<div class="big">${n}<small> vélo${n === "1" ? "" : "s"}</small></div><p>${esc(st!.p.name.replace(/^Vélhop\s*/i, ""))} · ${fmtDist(st!.d)}</p>${rainNote()}`
    : `<div class="big sm">Stations</div><p>${st ? esc(st.p.name.replace(/^Vélhop\s*/i, "")) : "Vélos en libre-service"}</p>`}</button>`;
}

/** Pluie maintenant ou bientôt : le tram plutôt que le vélo */
function rainNote(): string {
  const r = rainText(weather(() => render()));
  return r ? `<p class="wxnote">${esc(r)} : le tram reste une option</p>` : "";
}

/** Choix de la station Vélhop de l'accueil : la plus proche (par défaut), ou une station précise */
export function overlayBikePick(): string {
  const list = POIS.filter(p => p.kind === "velhop").map(p => ({ p, d: haversine(USER, p) })).sort((a, b) => a.d - b.d);
  const row = (id: string, name: string, sub: string, on: boolean): string =>
    `<button class="item${on ? " on" : ""}" data-bikest="${esc(id)}">${markerIcon("velhop", 28)}<span>${esc(name)}<br><small style="color:var(--mute)">${esc(sub)}</small></span>${on ? `<span class="ml pick">${check()}</span>` : ""}</button>`;
  return `<div class="overlay">${bar("Station Vélhop de l’accueil")}<main><div class="pad">
    <p class="src" style="margin:0 0 8px">La tuile Vélhop de l’accueil affiche les vélos disponibles à cette station.</p>
    ${row("", "La plus proche", "Selon la position actuelle", !S.bikeStation)}
    <div class="sub">Toutes les stations</div>
    ${list.map(({ p, d }) => row(p.id, p.name.replace(/^Vélhop\s*/i, ""), `${p.info ? p.info + " · " : ""}${fmtDist(d)}`, S.bikeStation === p.id)).join("") || '<div class="empty">Stations en cours de chargement…</div>'}
  </div></main></div>`;
}

/** Tuile infos trafic : nombre de perturbations et la première */
function trafficTile(): string {
  if (!MESSAGES.length) {
    const t = !navigator.onLine ? "Hors connexion" : !AUTONOMOUS && !CONFIG.CTS_TRAFFIC ? "Indisponible" : MSG_STATE.status === "loading" ? "Chargement…" : MSG_STATE.status === "error" ? "Indisponible pour le moment" : "Aucune perturbation signalée";
    return `<button class="tile tile-ok" data-act="msgs"><h2>${ic("bell")}Info trafic</h2><p class="msg">${t}</p></button>`;
  }
  const m = MESSAGES[0], n = MESSAGES.length;
  return `<button class="tile tile-alert" data-act="msgs"><h2>${ic("bell")}Info trafic · ${n}</h2>
    <div class="ls">${m.lines.slice(0, 3).map(l => lineChip(l, true)).join("")}</div><p class="msg">${esc(m.title)}${MSG_STATE.status === "error" ? " · Dernières infos connues" : ""}</p></button>`;
}

/** Tuiles « Maison » et « Travail » : durée du prochain trajet et heure de départ ; à régler d'un toucher si vide.
    Appui long : changer l'adresse. */
function placeTile(which: PlaceKey): string {
  const label = which === "home" ? "Maison" : ELSASS() ? "Boulot" : "Travail", icon: IconName = which === "home" ? "home" : "store";
  const p = S.places[which];
  if (!p) return `<button class="tile tile-place empty" data-place="${which}"><h2>${ic(icon)}${label}</h2><div class="big sm">Ajouter</div><p>Adresse ${which === "home" ? "du domicile" : "du travail"}</p></button>`;
  const near = haversine(USER, p) < 250;
  const c = near ? null : commuteTo(which), j = c?.j;
  const first = j?.legs.find(l => l.kind !== "walk");
  const body = near ? `<div class="big sm">Destination atteinte</div><p>${esc(p.label)}</p>`
    : !c ? `<div class="big sm">…</div><p>Calcul du trajet</p>`
    : !j ? `<div class="big sm">—</div><p>${c.error ? "Trajet indisponible" : "Aucun trajet trouvé"}</p>`
    : `<div class="big">${minutes(j.duration)}<small> min</small></div><p>${first ? `${lineChip(first.line ?? "?", true)} ` : ""}<span>${hm(first ? first.start : j.start)} → ${hm(j.end)}</span></p>${tripPunct(j)}`;
  return `<button class="tile tile-place" data-place="${which}" data-hold="place:${which}"><h2>${ic(icon)}${label}</h2>${body}</button>`;
}

/** Ponctualité des lignes du trajet, à ce type de jour et cette heure (30 derniers jours) : la moins ponctuelle compte */
function tripPunct(j: Journey): string {
  let worst: Punct | null = null;
  for (const l of j.legs) {
    if (l.kind === "walk" || l.kind === "ter" || !l.line) continue;
    ensureStats(l.line, () => { if (S.tab === "home" && !S.overlay) render(); });
    const st = STATS[l.line]?.v as LineStats | undefined;
    if (!st?.byBand) continue;
    const d = new Date(l.start), dow = d.getDay(), slot = d.getHours() * 2 + (d.getMinutes() >= 30 ? 1 : 0);
    const p = st.byBand[`${dow === 0 ? "D" : dow === 6 ? "S" : "W"}|${slot < 12 ? "n" : slot < 19 ? "pm" : slot < 32 ? "j" : slot < 39 ? "ps" : "s"}`];
    if (p && p.n >= 15 && (!worst || p.onTime < worst.onTime)) worst = p;
  }
  if (!worst) return "";
  const margin = worst.late >= 25 ? 5 : worst.late >= 15 ? 3 : 0;
  return `<p class="pq">À l’heure ${worst.onTime} %${margin ? ` · ${margin} min de marge` : ""}</p>`;
}

/** Choix de l'adresse « Maison » ou « Travail » */
export function overlayPlaceSet(which: PlaceKey): string {
  const label = which === "home" ? "la maison" : "le travail", cur = S.places[which];
  const items = S.placeSugg.map((p, i) => `<button class="item" data-pset="${i}">${p.stop ? pinIcon() : ic("map", 'width="22" height="22" fill="none" stroke="#7A8087" stroke-width="2"')}<span>${esc(p.label)}</span></button>`).join("");
  return `<div class="overlay">${bar(which === "home" ? "Adresse de la maison" : "Adresse du travail")}<main><div class="pad">
    <div class="field" style="margin-top:4px">${ic("search", 'width="22" height="22" fill="none" stroke="currentColor" stroke-width="2"')}<input id="pq" value="${esc(S.placeQ)}" placeholder="Adresse ou arrêt pour ${label}" autocomplete="off"></div>
    <button class="item" data-pset="me">${ic("target", 'width="22" height="22" fill="none" stroke="var(--accent)" stroke-width="2"')}<span>Ma position actuelle</span></button>
    ${items || (S.placeQ.trim().length > 1 ? '<div class="empty">Recherche…</div>' : "")}
    ${cur ? `<p class="src" style="margin:16px 0 8px">Adresse actuelle : ${esc(cur.label)}</p><button class="ghost" data-pset="del">Retirer cette adresse</button>` : ""}
  </div></main></div>`;
}

/* ============ MARCHÉ DE NOËL ============ */
/** Période du marché (chaque année, de fin novembre au 24 décembre ; la tuile apparaît une semaine avant) */
export function noelSeason(d = new Date()): boolean {
  const m = d.getMonth(), day = d.getDate();
  return (m === 10 && day >= 20) || (m === 11 && day <= 24);
}
const isNoelMsg = (m: TrafficMsg): boolean => /no[eë]l|christkindel|grande[- ]?[iî]le|pi[eé]tonn/i.test(m.title + " " + m.text);
/** Arrêts proches du marché (s'ils sont ouverts : à vérifier dans l'info trafic) */
const NOEL_STOPS = ["Homme de Fer", "Broglie", "Langstross Grand'Rue", "Porte de l'Hôpital", "République", "Alt Winmärik-Vieux Marché aux Vins"];

function noelTile(): string {
  if (!noelSeason()) return "";
  const n = MESSAGES.filter(isNoelMsg).length;
  return `<button class="tile w tile-noel" data-act="noel"><h2>${ic("star")}Marché de Noël</h2><div class="big sm">Venir en tram</div>
    <p>${n ? `${n} info${n > 1 ? "s" : ""} trafic liée${n > 1 ? "s" : ""} au marché` : "Parkings relais, arrêts proches et infos trafic"}</p></button>`;
}

export function overlayNoel(): string {
  const msgs = MESSAGES.filter(isNoelMsg);
  const prs = POIS.filter(p => p.kind === "pr").map(p => ({ p, free: Number(p.info?.match(/^(\d+)\s*places libres/)?.[1] ?? NaN) }))
    .sort((a, b) => (Number.isNaN(b.free) ? -1 : b.free) - (Number.isNaN(a.free) ? -1 : a.free));
  const prRow = ({ p, free }: { p: Poi; free: number }): string => {
    const f = FORECASTS[p.id]?.points?.find(x => x.t >= Date.now() + 50 * 60_000 && x.sure);
    return `<button class="item" data-poi="${esc(p.id)}">${markerIcon("pr", 28)}<span>${esc(p.name.replace(/^P\+R\s*/, ""))}<br><small style="color:var(--mute)">${Number.isNaN(free) ? "Places libres inconnues" : `${free} places libres`}${f ? ` · vers ${hm(f.t)} : ${f.bikes === 0 ? "complet" : `≈ ${f.bikes}`}` : ""}</small></span></button>`;
  };
  const stops = NOEL_STOPS.map(n => STOPS.find(s => s.name === n)).filter((s): s is Stop => !!s);
  return `<div class="overlay">${bar("Marché de Noël")}<main><div class="pad">
    <div class="noelhead"><b>Le centre-ville se rejoint en tram</b><small>Pendant le marché, la Grande Île est en grande partie piétonne en journée et le stationnement y est interdit. Le stationnement en parking relais est possible. Le ticket P+R comprend l’aller-retour en tram pour tous les passagers de la voiture.</small></div>
    <div class="sub">Info trafic liée au marché</div>
    ${msgs.length ? msgs.map(m => msgCard(m)).join("") : `<p class="src" style="margin:4px 0 12px">${MSG_STATE.status === "loading" ? "Chargement…" : "Aucune perturbation liée au marché annoncée par la CTS pour le moment."}</p>`}
    <div class="sub">Parkings relais</div>
    <div class="pgrp">${prs.map(prRow).join("")}</div>
    <div class="sub">Arrêts proches du marché</div>
    <p class="src" style="margin:0 0 8px">Certains peuvent être fermés en journée pendant le marché : l’info trafic ci-dessus indique les fermetures.</p>
    <div class="pgrp">${stops.map(s => `<button class="item" data-stop="${esc(s.id)}">${pinIcon()}<span>${esc(s.name)}</span><span class="ml">${s.lines.slice(0, 4).map(l => lineChip(l, true)).join("")}</span></button>`).join("")}</div>
  </div></main></div>`;
}

/** Accueil en tuiles : itinéraire, arrêts favoris (prochains passages), info trafic, Vélhop, lignes et services */
export function screenHome(): string {
  const town = ELSASS() ? `<div class="home-town" aria-hidden="true">${TOWN}</div>` : "";
  const favStops = S.fav.map(stopById).filter((s): s is Stop => !!s);
  // un seul favori, ou le dernier d'un nombre impair : tuile pleine largeur
  const favs = favStops.map((s, i) => `<div class="tile tile-stop${favStops.length % 2 && i === favStops.length - 1 ? " w" : ""}" role="button" tabindex="0" data-stop="${esc(s.id)}">
      <h2>${ic("star")}${esc(s.name)}</h2><div id="fav-${esc(s.id)}"></div></div>`).join("");
  const svc: [string, IconName, string][] = [
    ["Horaires par ligne", "clock", "tab:lines"], ["Ponctualité", "chart", "act:stats"], ["Parkings relais", "parking", "act:mapParkings"],
    ["Objets perdus", "lost", CTS_OBJETS_TROUVES], ["Aide et contact", "help", "act:help"]
  ];
  return `${town}<div class="pad tiles">
    <button class="tile w tile-go" data-tab="search"><h2>${ic("navigate")}Naviguer</h2><div class="big sm">Choisir une destination</div><p>Tram, bus, train, vélo ou à pied, guidé jusqu’à destination</p></button>
    ${noelTile()}
    ${placeTile("home")}${placeTile("work")}
    ${favs || `<button class="tile w tile-empty" data-act="favs"><h2>${ic("star")}Arrêts favoris</h2><p>Les prochains passages aux arrêts favoris s’affichent ici.</p></button>`}
    ${ONLINE_SERVICES ? trafficTile() + bikeTile() : ""}
    <div class="tile w tile-lines"><h2>${ic("tram")}Toutes les lignes</h2><div class="chips">${networkLines().map(chipAlert).join("")}</div></div>
    ${svc.map(([label, icon, to], i) => {
      // nombre impair : la dernière tuile prend toute la largeur
      const inner = `<span class="si">${ic(icon)}</span><b>${label}</b>`, cls = `tile tile-svc${svc.length % 2 && i === svc.length - 1 ? " w" : ""}`;
      return to.startsWith("act:") ? `<button class="${cls}" data-act="${to.slice(4)}">${inner}</button>`
        : to.startsWith("tab:") ? `<button class="${cls}" data-tab="${to.slice(4)}">${inner}</button>`
        : `<a class="${cls}" href="${to}" target="_blank" rel="noopener noreferrer">${inner}</a>`;
    }).join("")}
    <button class="tile-add w" data-act="favs">${ic("plus")}${favStops.length ? "Gérer mes arrêts favoris" : "Ajouter un arrêt favori"}</button>
    <p class="ver w">Kumm v${VERSION}</p>
  </div>`;
}

/** Contenu d'une tuile d'arrêt favori : les 3 prochains départs, toutes lignes confondues */
export function favRows(list: StopDeparture[]): string {
  const now = Date.now();
  const rows = list.flatMap(({ d }) => d.times.filter(t => t > now - 30000).slice(0, 1).map(t => ({ d, t })))
    .sort((a, b) => a.t - b.t).slice(0, 3);
  if (!rows.length) return '<p class="none">Aucun passage prévu</p>';
  return rows.map(({ d, t }) => {
    const m = mins(t);
    const realtime = liveDeparture(d, t);
    const atPlatform = m < 1 && realtime;
    return `<div class="trow">${lineChip(d.line, true)}<b class="dn">${esc(d.dest)}</b><i class="${m < 2 ? "soon" : ""}${atPlatform ? " q" : ""}">${atPlatform ? "À quai" : m + "′"}${realtime ? live : ""}</i></div>`;
  }).join("");
}

export function screenSearch(onMap = false): string {
  const q = fold(S.q);
  const stops = STOPS.filter(s => !q || fold(s.name).includes(q)).slice(0, 40);
  const lines = networkLines().filter(l => !q || l.toLowerCase() === q || dirs(l).some(d => fold(d).includes(q)));
  // lieux de la carte (P+R, Vélhop, Véloparks…) et adresses : chaque résultat mène à l'écran des itinéraires (« Naviguer »)
  const pois = q.length > 1 ? POIS.filter(p => fold(p.name).includes(q)).slice(0, 8) : [];
  const addr = q.length > 2 && S.searchAddr && fold(S.searchAddr.q) === q ? S.searchAddr.items : [];
  // véhicules en circulation, par le code de trajet attribué par Kumm (« hoeb2610241412 », « terelsass830860 ») ou le numéro du train
  const code = q.replace(/\s+/g, "");
  const vehs = code.length > 2 ? [...VEHICLES.values()].filter(v => v.n && (fold(v.n).includes(code) || (v.m === "ter" && /^\d+$/.test(code) && v.n.endsWith(code))))
    .sort((a, b) => fold(a.n!).indexOf(code) - fold(b.n!).indexOf(code) || a.n!.localeCompare(b.n!)).slice(0, 10) : [];
  const goBtn = (ref: string): string => `<button class="sgo" data-goto="${esc(ref)}" aria-label="Naviguer">${ic("navigate")}</button>`;
  const results = !q
    ? `<div class="empty">Rechercher un arrêt, une adresse, un lieu ou un code de trajet (« terelsass830860 »).${onMap ? "" : " Le bouton « Naviguer » ouvre les itinéraires disponibles."}<div class="ico">${ic("store")}${ic("bus")}${ic("parking")}${ic("bike")}${ic("clock")}</div></div>`
    : (lines.length ? `<div class="sub">Lignes</div>` + lines.map(l => `<button class="item" data-line="${esc(l)}">${lineChip(l, true)}<span>${esc(dirs(l)[0])} ⇄ ${esc(dirs(l)[1])}</span></button>`).join("") : "") +
      (vehs.length ? `<div class="sub">Véhicules en circulation</div>` + vehs.map(v => `<button class="item" data-follow="${esc(v.id)}">${lineChip(v.line, true)}<span><b>${esc(v.n!)}</b><br><small style="color:var(--mute)">vers ${esc(v.dest)}${v.w ? " · au terminus" : ""}</small></span></button>`).join("") : "") +
      (stops.length ? `<div class="sub">Arrêts</div>` + stops.map(s => `<div class="srow"><button class="item" data-stop="${esc(s.id)}">${pinIcon()}<span>${esc(s.name)}</span><span class="ml">${s.lines.slice(0, 6).map(l => lineChip(l, true)).join("")}</span></button>${onMap ? "" : goBtn("stop:" + s.id)}</div>`).join("") : "") +
      (pois.length ? `<div class="sub">Lieux</div>` + pois.map(p => `<button class="item" data-poi="${esc(p.id)}">${markerIcon(p.kind, 26)}<span>${esc(p.name)}<br><small style="color:var(--mute)">${esc(KINDS[p.kind].label)}</small></span></button>`).join("") : "") +
      (addr.length ? `<div class="sub">Adresses</div>` + addr.map((a, i) => `<button class="item" data-goto="addr:${i}">${pinIcon()}<span>${esc(a.label)}</span></button>`).join("") : "") +
      (!stops.length && !lines.length && !pois.length && !addr.length && !vehs.length ? `<div class="empty">${q.length > 2 && (!S.searchAddr || fold(S.searchAddr.q) !== q) ? "Recherche…" : `Aucun résultat pour « ${esc(S.q)} »`}</div>` : "");
  return `<div class="bar" style="padding:calc(10px + var(--safe-top)) 14px 10px"><div class="search" style="flex:1"><input id="sq" value="${esc(S.q)}" placeholder="Arrêt, adresse, lieu…" autocomplete="off"><span class="go">${ic("search")}</span></div></div>
  <div class="pad" style="padding-top:6px">
    ${onMap ? "" : `<button class="box" style="border:0;background:none;padding:6px 0;font-size:24px" data-tab="lines"><span>Voir toutes les lignes</span>${ic("chev", 'width="26" height="26" fill="none" stroke="currentColor" stroke-width="2"')}</button>`}
    ${results}
  </div>`;
}

export function screenLines(): string {
  return bar("Toutes les lignes", "tabHome") + `<div class="pad">${networkLines().map(l => `<button class="item" data-line="${esc(l)}">${lineChip(l)}<span>${esc(dirText(l))}<br><small style="color:var(--mute)">${isTram(l) ? "Tram" : "Bus"}</small></span>${hasAlert(l) ? '<span class="ml"><span class="warn" aria-label="Perturbation">!</span></span>' : ""}</button>`).join("")}</div>`;
}

export const layerCounts = (): Record<Layer, number> => {
  const c: Record<Layer, number> = { tram: 0, bus: 0, ter: 0, velhop: 0, velopark: 0, pr: 0 };
  STOPS.forEach(s => { c[kindOfStop(s)]++; });
  if (AUTONOMOUS) {
    c.tram ||= bundledStopCounts.tram;
    c.bus ||= bundledStopCounts.bus;
    c.ter ||= bundledStopCounts.ter;
  }
  POIS.forEach(p => { c[p.kind]++; });
  return c;
};

function nearbySheetLayout(): { height: string; label: string; grip: string; collapsed: boolean } {
  const collapsed = S.sheet === 0;
  const height = S.sheet === 2 ? (S.follow ? "64%" : "calc(100% - 132px - var(--safe-top))") : `calc(${collapsed ? "64px" : "42%"} + var(--navh, 0px))`;
  return { height, label: collapsed ? "Afficher les passages" : "Réduire", grip: ic(collapsed ? "up" : "down"), collapsed };
}

export function updateNearbySheet(): void {
  const sheet = document.querySelector<HTMLElement>(".map .sheet");
  if (!sheet) return;
  const { height, label, grip, collapsed } = nearbySheetLayout();
  sheet.style.height = height;
  sheet.classList.toggle("min", collapsed);
  const button = sheet.querySelector(".grab");
  button?.setAttribute("aria-label", label);
  if (button) button.innerHTML = grip;
  const heading = sheet.querySelector(".shead");
  if (collapsed) heading?.setAttribute("data-act", "sheet");
  else heading?.removeAttribute("data-act");
  const attribution = document.querySelector<HTMLElement>(".map .osm");
  if (attribution) attribution.style.bottom = `calc(${height} + 4px)`;
}

export function screenNearby(mapOnly = false): string {
  const { height, label, grip, collapsed } = nearbySheetLayout();
  const hasSheet = !mapOnly || !!S.follow;
  const counts = layerCounts();
  const chips = LAYERS.filter(k => !STATIC_SITE || ONLINE_SERVICES || k !== "velhop").map(k => `<button class="lyr ${S.layers[k] ? "on" : ""} ${!CONFIG.USE_MOCK && !counts[k] ? "nodata" : ""}" data-layer="${k}" aria-pressed="${S.layers[k]}">${markerIcon(k, 24)}<span>${KINDS[k].label}</span></button>`).join("");
  const background = `<div id="livemap-slot"></div><span class="osm" style="bottom:${hasSheet ? `calc(${height} + 4px)` : "8px"}">© OpenStreetMap, OpenMapTiles${S.prefs.retroMap ? " · API Géo" : ""}</span>`;
  return `<div class="map">
    ${background}
    <button class="msearch" ${mapOnly ? 'data-act="mapSearch"' : 'data-tab="search"'}>${ic("search")}<span>Choisir une destination</span></button>
    ${mapOnly ? `<button class="map-settings" data-act="prefs" aria-label="Paramètres" title="Paramètres">${ic("gear", 'stroke="currentColor"')}</button>` : ""}
    <div class="layers">${chips}</div>
    ${mapOnly ? "" : `<div class="mapbtns"><div class="tools"><button data-act="prefs" aria-label="Réglages">${ic("gear", 'stroke="currentColor"')}</button><button data-act="locate" aria-label="Me localiser">${ic("target", 'stroke="var(--accent)"')}</button>${S.prefs.retroMap ? `<button data-act="mapIsland" aria-label="Voir l’île entière">${ic("map", 'stroke="currentColor"')}</button>` : ""}</div></div>`}
    ${hasSheet ? `<div class="sheet${collapsed ? " min" : ""}" style="height:${height}">
      <button class="grab" data-act="sheet" aria-label="${label}">${grip}</button>
      ${S.follow ? followPanel(S.follow) : `<h2 class="shead"${collapsed ? ' data-act="sheet"' : ""}>À proximité</h2>
      <div class="seg pills">
        <button data-f="all" class="${S.filter === "all" ? "on" : ""}">Tout</button>
        <button data-f="tram" class="${S.filter === "tram" ? "on" : ""}">${ic("tram")}Tram</button>
        <button data-f="bus" class="${S.filter === "bus" ? "on" : ""}">${ic("bus")}Bus</button>
        <button data-f="ter" class="${S.filter === "ter" ? "on" : ""}">${ic("train")}TER</button>
      </div>
      <div class="list" id="nearlist"></div>`}
    </div>` : ""}
  </div>`;
}

/** Fiche d'un tram ou bus en circulation : destination et prochains arrêts */
/** Arrêts à venir du véhicule suivi (le panneau est mis à jour chaque seconde par la carte, voir livemap.ts) */
export function followStops(next: [string, number][]): string {
  return next.length
    ? next.map(([name, m]) => `<div class="stopline vn"><span class="d"></span><span class="r">${esc(name)}</span><b>${m < 1 ? "à l'approche" : m + " min"}</b></div>`).join("")
    : '<div class="empty">Arrivée au terminus.</div>';
}

/** Horaires de la course figés par la CTS : le véhicule peut être jusqu'à 1 à 2 min en avance ou en retard sur la carte */
const approxNote = (u: number, m?: string): string => `<div class="fapprox"><b>Position approximative</b><small>La CTS n’a pas actualisé ses horaires depuis ${u} min : le ${m === "bus" ? "bus" : "tram"} peut être en avance ou en retard d’une à deux minutes sur la carte.</small></div>`;

/** Écart avec l'horaire prévu, d'après la position partagée par un voyageur */
export const delayText = (sec: number): string => {
  const m = Math.round(sec / 60);
  return m >= 1 ? `${m} min de retard sur l’horaire annoncé` : m <= -1 ? `${-m} min d’avance sur l’horaire annoncé` : "à l’heure";
};


/** Panneau « À proximité » remplacé par le véhicule suivi : ligne, trajet, prochain arrêt, état, prochains arrêts */
function followPanel(f: { id: string; paused: boolean }): string {
  const v = VEHICLES.get(f.id);
  if (!v) return `<h3>Véhicule</h3><div class="empty">Ce véhicule n'est plus en circulation.</div>`;
  const info = followInfo(v), first = info.next[0];
  return `<div class="fhead">${lineChip(v.line)}<div class="ft"><b>vers ${esc(v.dest)}</b>${v.n ? `<small class="fcode" data-hold="copy:${esc(v.n)}">Trajet ${esc(v.n)}</small>` : ""}</div>
      <button class="fclose" data-act="unfollow" aria-label="Arrêter de suivre"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button></div>
    ${v.g ? `<div class="fshared"><span class="ride-dot"></span>Position partagée par un voyageur à bord${v.d !== undefined ? ` · ${delayText(v.d)}` : ""}</div>` : ""}
    ${v.x ? `<div class="fstall"><b>Immobilisé depuis ${Math.max(1, Math.round((serverNow() - v.x) / 60000))} min</b><small>La CTS repousse sans cesse son arrivée au prochain arrêt : panne, accident ou bouchon. Position estimée au moment où il s’est arrêté.</small></div>` : v.u && v.rt ? approxNote(v.u, v.m) : ""}
    <div class="fstats">
      <div><b id="fv-next">${first ? (first[1] < 1 ? "< 1 min" : first[1] + " min") : "—"}</b><small id="fv-nextname">${first ? esc(first[0]) : "terminus"}</small></div>
      <div class="fstate"><b id="fv-state">${esc(info.state)}</b></div>
    </div>
    ${S.journey?.detail.id === v.id ? `<div class="ftrip"><span>${ic("bell", 'width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"')}Alerte avant ${esc(S.journey.detail.calls[S.journey.alight]?.name ?? "")}</span><button class="stop" data-jstop="1">Arrêter</button></div>` : ""}
    ${f.paused ? `<button class="go fre" data-act="refollow">${ic("target", 'stroke="currentColor"')} Suivre de nouveau</button>` : ""}
    <div class="list"><div style="position:relative;--c:${COLORS[lineLabel(v.line)] ?? "#1296A8"}"><div class="rail"></div><div id="fv-stops">${followStops(info.next)}</div></div>
      <small class="src" style="display:block;margin-top:10px">Position estimée d'après les horaires ${v.m === "ter" ? "de la SNCF" : "de la CTS"} : ce n'est pas un GPS.</small></div>`;
}

export function overlayVehicle(id: string): string {
  const v = VEHICLES.get(id);
  if (!v) return `<div class="overlay">${bar("Véhicule")}<main><div class="pad"><div class="empty">Ce véhicule n'est plus en circulation.</div></div></main></div>`;
  const now = serverNow();
  const next = v.next.filter(([, t]) => t > now).map(([name, t]) => {
    const m = Math.max(0, Math.round((t - now) / 60000));
    return `<div class="stopline vn"><span class="d"></span><span class="r">${esc(name)}</span><b>${m < 1 ? "à l'approche" : m + " min"}</b></div>`;
  }).join("");
  const wait = v.w ? Math.max(0, Math.round((v.a[2] - now) / 60000)) : null;
  return `<div class="overlay">${bar(v.m === "ter" ? "Train TER" : "Ligne " + lineLabel(v.line))}<main><div class="pad">
    <div style="display:flex;gap:12px;align-items:center;margin-bottom:6px">${lineChip(v.line)}<b style="font-size:18px">vers ${esc(v.dest)}</b></div>
    ${v.g ? `<div class="fshared" style="margin:0 0 10px"><span class="ride-dot"></span>Position partagée par un voyageur à bord${v.d !== undefined ? ` · ${delayText(v.d)}` : ""}</div>` : ""}
    ${v.x ? `<div class="fstall"><b>Immobilisé depuis ${Math.max(1, Math.round((serverNow() - v.x) / 60000))} min</b><small>La CTS repousse sans cesse son arrivée au prochain arrêt : panne, accident ou bouchon. Position estimée au moment où il s’est arrêté.</small></div>` : v.u && v.rt ? approxNote(v.u, v.m) : ""}
    ${wait !== null ? `<div class="box vwait"><b>Au terminus</b><span>Départ ${wait < 1 ? "imminent" : `dans ${wait} min`}</span></div>` : ""}
    ${v.n ? `<div class="vno" data-hold="copy:${esc(v.n)}">Trajet <b>${esc(v.n)}</b><small>${v.m === "ter" ? "TER d’Alsace (Elsàss en alsacien) et numéro du train." : "Terminus de départ, ligne, date et heure de départ prévue."}</small></div>` : ""}
    <small class="src" style="display:block;margin-bottom:14px">Position estimée à partir des horaires.</small>
    ${messagesFor(v.line).map(m => `<button class="box" data-act="msgs" style="display:flex;gap:10px;align-items:center;margin-bottom:10px;text-align:left${m.channel === "disruption" ? ";border-color:#E8402F" : ""}"><span class="warn">!</span><span style="flex:1"><b>${esc(m.title)}</b>${m.period ? `<br><small style="color:var(--mute)">${esc(m.period)}</small>` : ""}</span></button>`).join("")}
    <div class="sub" style="margin-top:0">Prochains arrêts</div>
    <div style="position:relative;--c:${COLORS[lineLabel(v.line)] ?? "#1296A8"}"><div class="rail"></div>${next || '<div class="empty">Arrivée au terminus.</div>'}</div>
  </div></main></div>`;
}

export function overlayPoi(id: string): string {
  const p = POIS.find(x => x.id === id);
  if (!p) return "";
  const source = p.source === "cts" ? "CTS Open Data" : p.source === "eurometropole" ? "Eurométropole de Strasbourg" : p.source === "velhop" || p.kind === "velhop" ? "Vélhop / GBFS" : "";
  const when = p.updatedAt ? `${p.source === "eurometropole" ? "Relevé" : "Mis à jour"} le ${CTS_UPDATED.format(p.updatedAt)}` : "";
  const credits = [source && `Source : ${source}`, when].filter(Boolean).join(" · ");
  return `<div class="overlay">${bar(p.name)}<main><div class="pad">
    <div style="display:flex;gap:12px;align-items:center;margin-bottom:14px">${markerIcon(p.kind, 44)}<b style="font-size:19px">${KINDS[p.kind].label}</b></div>
    ${p.info || p.kind === "velhop" ? `<div class="box" style="margin-bottom:14px"><span>${esc(p.info ?? "Disponibilité inconnue")}${credits ? `<br><small class="src">${esc(credits)}</small>` : ""}</span></div>` : ""}
    ${p.kind === "velhop" || p.kind === "pr" ? bikeForecastHtml(p.id, p.kind === "pr") : ""}
    <button class="go" data-poitrip="${esc(p.id)}">${ic("navigate", 'width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"')}Naviguer</button>
  </div></main></div>`;
}

/** Vélos (station Vélhop) ou places libres (parking relais) attendus dans les 4 prochaines heures, d'après l'habitude du lieu */
function bikeForecastHtml(id: string, park = false): string {
  if (!ONLINE_SERVICES || !navigator.onLine) return "";
  const f = FORECASTS[id], pts = f?.points?.filter(x => x.t > Date.now() + 60_000) ?? [];
  if (!f || f.failed || !pts.length) return `<div class="bfc"><h2>${ic("chart")}Prévision</h2><p class="src">${!f ? "Chargement…" : "Prévision indisponible pour le moment."}</p></div>`;
  const where = park ? "ce parking" : "cette station";
  if (!pts.some(x => x.sure)) return `<div class="bfc"><h2>${ic("chart")}Prévision</h2><p class="src">Kumm apprend encore les habitudes de ${where} : la prévision sera disponible d’ici quelques jours.</p></div>`;
  const max = Math.max(4, ...pts.map(x => x.bikes + x.docks), ...pts.map(x => x.bikes));
  const soon = pts.find(x => x.t >= Date.now() + 50 * 60_000) ?? pts[0];
  const unit = park ? `place${soon.bikes > 1 ? "s" : ""} libre${soon.bikes > 1 ? "s" : ""}` : `vélo${soon.bikes > 1 ? "s" : ""}`;
  const bars = pts.map(x => `<span class="bb${x.sure ? "" : " unsure"}${x.bikes === 0 ? " zero" : ""}"><em>${x.bikes}</em><i style="height:${Math.max(4, Math.round((x.bikes / max) * 100))}%"></i><small>${hm(x.t)}</small></span>`).join("");
  return `<div class="bfc"><h2>${ic("chart")}Prévision</h2>
    <p class="bsum">Vers ${hm(soon.t)} : <b>${soon.bikes === 0 && park ? "complet" : `environ ${soon.bikes} ${unit}`}</b>${soon.empty >= 0.3 ? ` · souvent ${park ? "complet" : "vide"} à cette heure (${Math.round(soon.empty * 100)} % du temps)` : ""}</p>
    <div class="bbars${park ? " park" : ""}">${bars}</div>
    <p class="src">Estimation d’après les relevés des dernières semaines à la même heure.${park ? "" : " Les vélos peuvent partir à tout moment."}</p></div>`;
}

/* ---------- itinéraires ---------- */
export const nearestStops = (n: number, from: LL = USER): { s: Stop; d: number }[] =>
  STOPS.map(s => ({ s, d: haversine(from, s) })).sort((x, y) => x.d - y.d).slice(0, n);


function suggestionsHtml(): string {
  const sg = S.trip.sugg;
  if (!sg) return "";
  const me = sg.field === "from" ? `<button class="item" data-sg="me">${ic("target", 'width="22" height="22" fill="none" stroke="var(--accent)" stroke-width="2"')}<span>Ma position</span></button>` : "";
  const items = sg.items.map((p, i) => `<button class="item" data-sg="${i}">${p.stop ? pinIcon() : ic("map", 'width="22" height="22" fill="none" stroke="#7A8087" stroke-width="2"')}<span>${esc(p.label)}</span>${p.stop ? `<span class="ml">${p.stop.lines.slice(0, 4).map(l => lineChip(l, true)).join("")}</span>` : ""}</button>`).join("");
  return me + (items || `<div class="empty" style="padding:24px">Recherche…</div>`);
}

/** Repli si le calculateur est injoignable : lignes directes d'après les arrêts connus */
export async function directLineCards(origin: Place, dest: Place): Promise<{ lines: PlanCtx["lines"]; cards: { score: number; html: string }[] }> {
  const lines: PlanCtx["lines"] = {};
  const cards: { score: number; html: string }[] = [];
  const near = nearestStops(20, origin).filter(x => x.d < 1500);
  const destNear = nearestStops(40, dest).filter(x => x.d < 800);
  for (const { s: board, d: dBoard } of near) {
    for (const l of board.lines) {
      if (lines[l]) continue;
      const alt = destNear.find(x => x.s.lines.includes(l) && x.s.name !== board.name);
      if (!alt) continue;
      lines[l] = { board, alight: alt.s };
      const deps = (await nextDepartures(board)).filter(x => x.line === l).sort((x, y) => x.times[0] - y.times[0]);
      cards.push({
        score: dBoard + alt.d,
        html: `<div class="trip"><div class="top"><span style="display:flex;gap:10px;align-items:center">${lineChip(l)}<b style="font-size:18px">${esc(board.name)}</b></span><span style="color:var(--mute)">🚶 ~${walkMin(dBoard)} min</span></div>`
          + (deps.length ? deps.slice(0, 2).map(x => `<div style="display:flex;justify-content:space-between;margin-top:6px;gap:8px"><span>vers <b>${esc(x.dest)}</b></span><span style="white-space:nowrap">${x.times.slice(0, 2).map(t => mins(t) + " min").join(" · ")}</span></div>`).join("") : '<small style="color:var(--mute)">Aucun passage prévu</small>')
          + `<div class="legs" style="margin-top:8px"><small>Descendre à ${esc(alt.s.name)}, puis 🚶 ~${walkMin(alt.d)} min jusqu’à la destination</small></div>`
          + `<div class="acts"><button class="go" data-nav="board:${esc(l)}">Démarrer la navigation</button></div></div>`
      });
    }
  }
  cards.sort((a, b) => a.score - b.score);
  return { lines, cards };
}

/** Étapes à afficher : une marche de quelques mètres (changement de quai) n'apporte rien */
const shownLegs = (j: Journey): JLeg[] => j.legs.filter(l => l.kind !== "walk" || (l.distance ?? 999) >= 50 || l.duration >= 120);

/** Détail d'un trajet choisi : chaque étape, puis le guidage */
function journeySteps(j: Journey, i: number): string {
  const steps = shownLegs(j).map(l => {
    if (l.kind === "walk") return `<div class="jl"><span class="jw">${ic("walk")}</span><span>${minutes(l.duration)} min à pied${l.distance ? ` · ${fmtDist(l.distance)}` : ""}</span></div>`;
    return `<div class="jl"><span>${lineChip(l.line ?? "?", true)}</span><span><b>${esc(l.from.name)}</b> ${hm(l.start)} → <b>${esc(l.to.name)}</b> ${hm(l.end)}<br><small style="color:var(--mute)">${l.headsign ? `vers ${esc(l.headsign)} · ` : ""}${minutes(l.duration)} min${l.stops ? ` · ${l.stops + 1} arrêts` : ""}${l.realTime ? " · temps réel" : ""}</small></span></div>`;
  }).join("");
  return `<div class="jdet">${steps}<div class="acts"><button class="go" data-nav="j:${i}">Démarrer la navigation</button></div></div>`;
}

/** Une ligne de la liste des trajets : horaires, durée, enchaînement des lignes ; touchée, elle s'affiche sur la carte */
function journeyRow(j: Journey, i: number): string {
  const on = i === S.trip.sel;
  const chev = '<span class="jc">›</span>';
  const chain = shownLegs(j).map(l => l.kind === "walk" ? `<span class="jwk">${ic("walk")}<small>${minutes(l.duration)}</small></span>` : lineChip(l.line ?? "?", true)).join(chev);
  const first = j.legs.find(l => l.kind !== "walk");
  const live = j.legs.some(l => l.kind !== "walk" && l.realTime);
  const info = first ? `Départ ${hm(first.start)} de ${esc(first.from.name)}${live ? " · temps réel" : ""}` : "";
  return `<button class="jrow${on ? " on" : ""}" data-sel="${i}">
      <span class="jr1"><b>${hm(j.start)} – ${hm(j.end)}</b><b>${fmtDur(j.duration)}</b></span>
      <span class="jr2">${chain}</span>
      <small>${info}${j.transfers ? ` · ${j.transfers} correspondance${j.transfers > 1 ? "s" : ""}` : " · direct"}</small>
    </button>${on ? journeySteps(j, i) : ""}`;
}

/** Durée affichée dans l'onglet d'un mode */
function modeDuration(mode: "transit" | "walk" | "bike"): string {
  const t = TRIP;
  if (!t) return "";
  const part = t[mode];
  if (part.status === "loading" && !part.data) return "…";
  if (mode === "transit") { const d = t.transit.data ?? []; return d.length ? fmtDur(Math.min(...d.map(j => j.duration))) : "–"; }
  if (mode === "walk") return t.walk.data ? fmtDur(t.walk.data.duration) : "–";
  return t.bike.data?.length ? fmtDur(t.bike.data[0].duration) : "–";
}

const calculating = '<div class="empty" style="padding:24px">Calcul de l’itinéraire…</div>';

/** Liste sous la carte, pour le mode choisi */
/** Itinéraire à vélo, ou à pied de plus de 10 min, quand il pleut : rappel que les transports gardent au sec */
function tripList(): string {
  const t = TRIP, r = S.trip.mode === "transit" ? null : rainText(weather(() => render()));
  const wx = r && t && (S.trip.mode === "bike" || (t.walk.data?.duration ?? 0) > 600)
    ? `<div class="wxbar">${esc(r)} à Strasbourg : les transports permettent de voyager à l’abri.<button class="pill" data-mode="transit">Voir les transports</button></div>` : "";
  return wx + tripResults();
}

function tripResults(): string {
  const t = TRIP;
  if (!t) return calculating;
  if (S.trip.mode === "walk") {
    if (!t.walk.data) return t.walk.status === "loading" ? calculating : `<div class="empty">Itinéraire à pied indisponible (${esc(t.walk.error ?? "")})</div>`;
    const r = t.walk.data;
    return `<div class="jrow on"><span class="jr1"><b>${fmtDur(r.duration)} <span class="jm">(${fmtDist(r.distance)})</span></b></span><small>Itinéraire guidé, virage par virage</small></div>
      <div class="jdet"><div class="acts"><button class="go" data-nav="walk">Démarrer</button></div></div>`;
  }
  if (S.trip.mode === "bike") {
    if (!t.bike.data?.length) return t.bike.status === "loading" ? calculating : `<div class="empty">Itinéraire vélo indisponible (${esc(t.bike.error ?? "")})</div>`;
    return t.bike.data.map((r, i) => {
      const on = i === S.trip.sel;
      return `<button class="jrow${on ? " on" : ""}" data-sel="${i}"><span class="jr1"><b>${fmtDur(r.duration)} <span class="jm">(${fmtDist(r.distance)})</span></b><small>${i === 0 ? "le plus rapide" : "autre itinéraire"}</small></span><small>${r.steps.length} consignes · pistes et voies cyclables d’OpenStreetMap</small></button>`
        + (on ? `<div class="jdet"><div class="acts"><button class="go" data-bikenav="${i}">Démarrer à vélo</button></div></div>` : "");
    }).join("");
  }
  const list = t.transit.data ?? [];
  if (list.length) {
    const reset = Date.now() - whenResetAt < 90_000 ? `<p class="src treset">L’heure choisie était passée : voici les horaires pour maintenant.</p>` : "";
    const fresh = `<div class="trefresh"><span>${t.transit.status === "loading" ? "Mise à jour des horaires…" : `Horaires de ${hm(t.at)}`}</span><button class="pill" data-act="replan">Actualiser</button></div>`;
    const note = t.transit.status === "error" ? "Mise à jour impossible. Derniers trajets connus."
      : AUTONOMOUS ? "Accès et correspondances à pied estimés." : "";
    return reset + fresh + list.map(journeyRow).join("") + (note ? `<small class="src">${note}</small>` : "");
  }
  if (t.transit.status === "loading") return calculating;
  const why = t.transit.status === "error"
    ? (AUTONOMOUS && S.prefs.stepFree
      ? "Itinéraires sans escaliers : Bientôt disponible (l’accessibilité des correspondances n’est pas vérifiable hors ligne). Seules les lignes directes sont proposées."
      : `Calculateur d'itinéraires injoignable (${esc(t.transit.error ?? "")}) : seules les lignes directes sont proposées.`)
    : "Aucun trajet en transports trouvé : voici les lignes directes proches.";
  return `<small class="src" style="display:block;margin-bottom:10px">${why}</small>` + (t.fallback ?? calculating);
}

/** « Partir maintenant », « Partir à 08:00 », « Arriver avant 08:00 · demain » */
function whenLabel(w: { kind: "now" | "depart" | "arrive"; at: number }): string {
  if (w.kind === "now") return "Partir maintenant";
  const d = new Date(w.at), now = new Date();
  const hmTxt = d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - day) / 864e5);
  const when = diff === 0 ? "" : diff === 1 ? " · demain" : ` · ${d.toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short" })}`;
  return `${w.kind === "arrive" ? "Arriver avant" : "Partir à"} ${hmTxt}${when}`;
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** Panneau du bas : heure du trajet en transports (affiché par-dessus l'écran, voir main.ts) */
export function whenSheet(): string {
  const w = S.trip.whenDraft;
  if (!w) return "";
  const d = new Date(w.at);
  const kinds = [["now", "Maintenant"], ["depart", "Partir à"], ["arrive", "Arriver avant"]] as const;
  return `<div class="wback" data-act="whenClose"></div><div class="wsheet" role="dialog" aria-label="Heure du trajet">
    <b class="wtitle">Heure du trajet</b>
    <div class="wtabs">${kinds.map(([k, l]) => `<button data-wk="${k}" class="${w.kind === k ? "on" : ""}">${l}</button>`).join("")}</div>
    ${w.kind === "now" ? "" : `
    <div class="wpick">
      <input id="wdate" type="date" value="${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}" aria-label="Date">
      <input id="wtime" type="time" value="${pad2(d.getHours())}:${pad2(d.getMinutes())}" aria-label="Heure">
    </div>
    <div class="wquick"><button data-wq="15">+15 min</button><button data-wq="60">+1 h</button><button data-wq="t8">Demain 8h</button></div>`}
    <button class="go wok" data-act="whenOk">Valider</button>
  </div>`;
}

export function screenTrips(): string {
  const t = S.trip;
  const pin = '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M12 22s7-6.5 7-12a7 7 0 0 0-14 0c0 5.5 7 12 7 12z" fill="#E8402F"/><circle cx="12" cy="10" r="2.6" fill="#fff"/></svg>';
  const form = `<div class="thead">
    <button class="tback" data-act="tabHome" aria-label="Retour">${ic("back")}</button>
    <div class="trail"><i class="tdot"></i><i class="tline"></i>${pin}</div>
    <div class="tinputs">
      <input id="tfrom" value="${esc(t.fromText)}" placeholder="Départ" autocomplete="off">
      <input id="tto" value="${esc(t.toText)}" placeholder="Destination" autocomplete="off">
    </div>
    <button class="tswap" data-act="swap" aria-label="Inverser départ et destination">${ic("swap")}</button>
  </div>`;
  if (t.sugg) return form + `<div class="pad">${suggestionsHtml()}</div>`;
  if (t.dest && t.fromIsMe && !S.locOn) return form + `<div class="empty" style="padding-top:70px">Position indisponible. Sélectionner un autre départ ou <button class="pill" data-act="locate">Localiser</button>.</div>`;
  if (!tripReady()) return form + `<div class="empty" style="padding-top:70px">Sélectionner un départ (adresse ou « Ma position ») et une destination.</div>`;
  const modes: { id: "transit" | "walk" | "bike"; icon: IconName; label: string }[] = [
    { id: "transit", icon: "tram", label: "Transports" }, { id: "walk", icon: "walk", label: "À pied" }, { id: "bike", icon: "bike", label: "Vélo" }
  ];
  const whenRow = t.mode !== "transit" ? "" : `<div class="twhen"><button class="twchip" data-act="when">${ic("clock")}<span>${esc(whenLabel(t.when))}</span><b>▾</b></button></div>`;
  const tabs = `<div class="tmodes">${modes.map(m => `<button data-mode="${m.id}" class="${t.mode === m.id ? "on" : ""}" aria-label="${m.label}">${ic(m.icon)}<span>${modeDuration(m.id)}</span></button>`).join("")}</div>`;
  return form + tabs + whenRow + `<div class="tmap"><div id="tripmap-slot"></div><span class="osm">© OpenStreetMap, OpenMapTiles</span></div><div class="pad tlist">${tripList()}</div>`;
}

/* ============ ÉCRANS SUPERPOSÉS ============ */
/** Arrêt de l'application pour un quai d'un parcours : par son code, sinon par son nom */
function stopForCall(code: string, name: string): Stop | undefined {
  return STOPS.find(s => s.quays?.some(q => q.code === code)) ?? STOPS.find(s => stopKey(s.name) === stopKey(name));
}

/** Tronçons d'une ligne coupée, dans l'ordre du trajet : le terminus de l'un est au plus près du départ du suivant */
function orderParts(parts: LineRoute[]): LineRoute[] {
  if (parts.length < 2) return parts;
  const at = (p: LineRoute, i: number): Stop | undefined => stopForCall(p.codes.at(i)!, p.names.at(i)!);
  const gap = (a: LineRoute, b: LineRoute): number => {
    const x = at(a, -1), y = at(b, 0);
    return x && y ? Math.hypot(x.lat - y.lat, (x.lon - y.lon) * 0.66) : 1;
  };
  const best = (rest: LineRoute[], seq: LineRoute[]): { seq: LineRoute[]; d: number } => !rest.length ? { seq, d: 0 }
    : rest.map(p => { const r = best(rest.filter(q => q !== p), [...seq, p]); return { seq: r.seq, d: r.d + (seq.length ? gap(seq.at(-1)!, p) : 0) }; })
      .reduce((a, b) => (b.d < a.d ? b : a));
  return parts.length > 5 ? parts : best(parts, []).seq;
}

export function overlayLine(l: string): string {
  const r = LINE_ROUTES[l];
  // un onglet par terminus : les parcours principaux de chaque sens, puis les embranchements fréquents vers un autre terminus
  // (ligne 74 : ÉcoParc Rhénan et Vendenheim Artisans, dans le même sens pour la CTS). Un passage qui s'arrête en route
  // (terminus partiel sur le parcours principal) reste mentionné sous la liste.
  const onMain = (name: string): boolean => !!r?.main.some(m => m.names.includes(name));
  const branches = r ? r.other.filter((o, i, a) => !r.main.some(m => m.dest === o.dest) && !onMain(o.names[o.names.length - 1])
    && a.findIndex(x => x.dest === o.dest) === i) : [];
  const tabsList = r ? [...r.main, ...branches] : [];
  const route = tabsList[Math.min(S.lineDir, tabsList.length - 1)];
  const row = (id: string | undefined, name: string): string => id
    ? `<button class="stopline" style="width:100%;text-align:left" data-stop="${esc(id)}"><span class="d"></span><span class="r">${esc(name)}</span></button>`
    : `<div class="stopline"><span class="d"></span><span class="r">${esc(name)}</span></div>`;
  let list: string, title = dirText(l);
  if (route) {
    const parts = orderParts([route, ...(route.extra ?? [])]);
    const rail = (p: LineRoute): string => {
      // un arrêt une seule fois, même si la CTS en donne deux quais à la suite
      const rows: { id?: string; name: string }[] = [];
      p.codes.forEach((c, i) => { const s = stopForCall(c, p.names[i]), name = s?.name ?? p.names[i];
        if (rows.at(-1)?.name !== name) rows.push({ id: s?.id, name }); });
      return `<div style="position:relative;margin-top:10px"><div class="rail"></div>${rows.map(x => row(x.id, x.name)).join("")}</div>`;
    };
    const lastDest = (m: LineRoute): string => orderParts([m, ...(m.extra ?? [])]).at(-1)!.dest;
    title = `${parts[0].from} ⇄ ${lastDest(route)}`;
    const others = r.other.filter(o => !branches.includes(o) && !tabsList.some(m => m.from === o.from && m.dest === o.dest));
    list = (tabsList.length > 1 ? `<div class="ldirs${tabsList.length > 2 ? " many" : ""}" role="group" aria-label="Sens">${tabsList.map((m, i) =>
      `<button data-ldir="${i}" class="${m === route ? "on" : ""}">vers ${esc(lastDest(m))}</button>`).join("")}</div>` : "") +
      (parts.length > 1 ? `<p class="src" style="margin-top:12px">La ligne circule en ${parts.length} tronçons séparés (travaux ou perturbation).</p>` : "") +
      parts.map((p, i) => (i ? `<div class="sub" style="margin-top:16px">Tronçon ${i + 1} : ${esc(p.from)} → ${esc(p.dest)}</div>` : parts.length > 1 ? `<div class="sub" style="margin-top:12px">Tronçon 1 : ${esc(p.from)} → ${esc(p.dest)}</div>` : "") + rail(p)).join("") +
      (others.length ? `<p class="src" style="margin-top:14px">Certains passages font un autre parcours : ${others.map(o => `${esc(o.from)} → ${esc(o.dest)}`).join(" ; ")}.</p>` : "");
  } else if (!r) list = `<div class="empty">Chargement du parcours…</div>`;
  else {
    // parcours pas encore connu du serveur (ligne qui n'a pas circulé depuis sa mise en route) : liste sans ordre
    const stops = STOPS.filter(s => s.lines.includes(l));
    list = `<p class="src" style="margin-top:10px">${r.failed ? "Parcours indisponible pour le moment" : "Ordre des arrêts pas encore connu"} : arrêts desservis, par ordre alphabétique.</p>
      <div style="position:relative;margin-top:10px"><div class="rail"></div>${stops.map(s => row(s.id, s.name)).join("")}</div>`;
  }
  return `<div class="overlay" style="--c:${COLORS[l] ?? "#777"}">${bar("Ligne " + l)}
   <main><div class="pad"><div style="display:flex;gap:12px;align-items:center;margin-bottom:6px">${lineChip(l)}<b style="font-size:18px">${esc(title)}</b></div>
   ${messagesFor(l).length ? `<div style="margin:10px 0">${messagesFor(l).map(m => msgCard(m, false)).join("")}</div>` : ""}
   ${list}${linePunct(l)}</div></main></div>`;
}

/* ============ PONCTUALITÉ ============ */
/** Barre empilée : à l'heure, en retard, en avance */
const punctBar = (p: Punct): string => `<span class="pbar" aria-hidden="true"><i class="ok" style="width:${p.onTime}%"></i><i class="late" style="width:${p.late}%"></i><i class="early" style="width:${p.early}%"></i></span>`;
const avgDelay = (sec: number): string => (Math.abs(sec) < 60 ? `${sec >= 0 ? "+" : "−"}${Math.abs(sec)} s` : `${sec >= 0 ? "+" : "−"}${Math.round(Math.abs(sec) / 6) / 10} min`.replace(".", ","));
const sinceText = (st: { since: string | null; days: number }): string => {
  if (!st.since) return `${st.days} derniers jours`;
  const d = new Date(Number(st.since.slice(0, 4)), Number(st.since.slice(4, 6)) - 1, Number(st.since.slice(6, 8)));
  return Date.now() - d.getTime() > (st.days - 1) * 86_400_000 ? `${st.days} derniers jours` : `depuis le ${d.toLocaleDateString("fr-FR", { day: "numeric", month: "long" })}`;
};
const PUNCT_NOTE = `<p class="src">Mesuré par Kumm : chaque passage en temps réel est comparé à l’horaire prévu de la CTS. À l’heure : de 1 min d’avance à 3 min de retard.</p>`;
const DAYS: [string, string][] = [["W", "En semaine"], ["S", "Le samedi"], ["D", "Le dimanche"]];
const BANDS: [string, string][] = [["pm", "Pointe du matin · 6 h - 9 h 30"], ["j", "Journée"], ["ps", "Pointe du soir · 16 h - 19 h 30"], ["s", "Soirée"], ["n", "Nuit et petit matin"]];

/** Page d'une ligne : sa ponctualité sur 30 jours */
function linePunct(l: string): string {
  if (!ONLINE_SERVICES) return "";
  const st = STATS[l]?.v as LineStats | undefined;
  if (!st || st.all.n < 20) {
    const status = !navigator.onLine ? "Indisponible hors connexion." : STATS[l]?.failed ? "Statistiques indisponibles pour le moment." : st ? `${st.all.n} passages mesurés sur les 20 nécessaires.` : "Chargement…";
    return `<section class="punct"><h2>${ic("chart")}Ponctualité</h2><p class="src">${status}</p></section>`;
  }
  const row = (label: string, p: Punct | undefined): string => !p || p.n < 10 ? "" :
    `<div class="prow"><span class="pl">${esc(label)}</span>${punctBar(p)}<b>${p.onTime} %</b></div>`;
  const bands = BANDS.map(([k, label]) => row(label, st.byBand["W|" + k])).join("");
  return `<section class="punct"><h2>${ic("chart")}Ponctualité <small>${esc(sinceText(st))}</small></h2>
    <div class="pbig"><b>${st.all.onTime} %</b><span>à l’heure<small>${st.all.late} % en retard · ${st.all.early} % en avance · moyenne <span style="white-space:nowrap">${avgDelay(st.all.avg)}</span></small></span></div>
    ${punctBar(st.all)}
    <div class="pgrp">${DAYS.map(([k, label]) => row(label, st.byDay[k])).join("")}</div>
    ${bands ? `<div class="sub">En semaine, selon l’heure</div><div class="pgrp">${bands}</div>` : ""}
    ${PUNCT_NOTE}</section>`;
}

/** Ponctualité de tout le réseau, ligne par ligne */
export function overlayStats(): string {
  const r = STATS[""], st = r?.v as NetStats | undefined;
  let body: string;
  if (!ONLINE_SERVICES) body = `<div class="empty">Le relais de données est indisponible.</div>`;
  else if (!st && !navigator.onLine) body = `<div class="empty">Statistiques indisponibles hors connexion.</div>`;
  else if (!r) body = `<div class="empty">Chargement…</div>`;
  else if (!st?.lines.length) body = `<div class="empty">${r.failed ? "Statistiques indisponibles pour le moment." : "Données insuffisantes pour le moment. De nouveaux passages seront mesurés au cours des prochaines heures."}</div>`;
  else {
    const all = st.lines.reduce((a, x) => ({ n: a.n + x.n, ok: a.ok + (x.onTime * x.n) / 100, late: a.late + (x.late * x.n) / 100 }), { n: 0, ok: 0, late: 0 });
    const trams = st.lines.filter(x => isTram(x.line)), buses = st.lines.filter(x => !isTram(x.line));
    const list = (xs: NetStats["lines"]): string => xs.map(x => `<button class="prow pline" data-line="${esc(x.line)}">${lineChip(x.line)}${punctBar(x)}<b>${x.onTime} %</b></button>`).join("");
    body = `<div class="pbig"><b>${Math.round((all.ok / all.n) * 100)} %</b><span>des passages à l’heure<small>${esc(sinceText(st))} · ${all.n.toLocaleString("fr-FR")} passages mesurés</small></span></div>
      <div class="plegend"><span><i class="ok"></i>À l’heure</span><span><i class="late"></i>En retard</span><span><i class="early"></i>En avance</span></div>
      ${trams.length ? `<div class="sub">Trams</div><div class="pgrp">${list(trams)}</div>` : ""}
      ${buses.length ? `<div class="sub">Bus</div><div class="pgrp">${list(buses)}</div>` : ""}
      ${PUNCT_NOTE}`;
  }
  return `<div class="overlay">${bar("Ponctualité")}<main><div class="pad punct flat">${body}</div></main></div>`;
}

/** Texte raccourci à un mot entier, avec « … » */
const cut = (t: string, n: number): string => (t.length <= n ? t : t.slice(0, t.lastIndexOf(" ", n)) + "…");

/** Ascenseur ou escalier mécanique indisponible à cet arrêt (d'après les infos trafic de la CTS) */
function elevatorNotice(name: string): string {
  return messagesForStop(name).filter(isElevatorMsg).map(m => `<button class="elev" data-act="msgs">${ic("access")}<span><b>${esc(m.title)}</b><small>${esc(cut(m.text.split(/(?<=\.)\s/)[0], 240))}</small></span></button>`).join("");
}

/* ---------- signalements des voyageurs ---------- */
export const REPORT_KINDS: [string, IconName, string][] = [
  ["lift", "access", "Ascenseur ou escalator en panne"], ["ticket", "ticket", "Distributeur de titres hors service"],
  ["screen", "clock", "Écran des horaires éteint"], ["crowd", "user", "Tram ou bus bondé"], ["damage", "help", "Arrêt dégradé ou sale"]
];
/** Problèmes signalés par les voyageurs à cet arrêt (montrés une fois confirmés par 2 personnes), et bouton pour en signaler */
function reportsBlock(stopId: string): string {
  if (AUTONOMOUS) return `<section class="reps"><div class="sub">Signalements des voyageurs</div><p>Bientôt disponible</p></section>`;
  const o = S.overlay?.k === "stop" ? S.overlay : null, items = REPORTS[stopId]?.items ?? [];
  const ago = (t: number): string => { const m = Math.round((Date.now() - t) / 60_000); return m < 60 ? `depuis ${Math.max(1, m)} min` : `depuis ${Math.round(m / 60)} h`; };
  const rows = items.map(r => {
    const k = REPORT_KINDS.find(x => x[0] === r.kind);
    if (!k) return "";
    return `<div class="rep${r.shown ? "" : " pending"}">${ic(k[1])}<span><b>${esc(k[2])}</b><small>${r.shown ? `Signalé par ${r.n} voyageurs · ${ago(r.since)}` : "Signalement visible après confirmation par un autre voyageur"}</small>
      <span class="rb"><button class="pill" data-rep="${r.kind}|yes">Toujours vrai</button><button class="pill" data-rep="${r.kind}|no">C’est réglé</button></span></span></div>`;
  }).join("");
  const picker = o?.rep ? `<div class="reppick"><b>Quel problème ?</b>${REPORT_KINDS.map(([k, icon, label]) => `<button class="item" data-rep="${k}|new">${ic(icon)}<span>${esc(label)}</span></button>`).join("")}
    <p class="src">Sans texte ni donnée personnelle. Le signalement s’efface seul (30 min pour un véhicule bondé, 2 jours au plus pour le reste).</p></div>` : "";
  return `${rows ? `<div class="reps"><div class="sub" style="margin-top:0">Signalé par les voyageurs</div>${rows}</div>` : ""}${picker}`;
}

/** Fiche d'un arrêt : une seule barre d'actions (y aller, horaires d'un autre moment) au lieu de liens empilés */
function stopActions(s: Stop, allowPlan: boolean): string {
  const o = S.overlay?.k === "stop" ? S.overlay : null;
  const other = (quayOf(s) || AUTONOMOUS && s.sncf) && o && !o.pick && !o.at;
  if (!allowPlan && !other) return "";
  return `<div class="sacts${allowPlan && other ? "" : " one"}">${allowPlan ? `<button class="go" data-goto="stop:${esc(s.id)}">${ic("navigate")}Y aller</button>` : ""}${other ? `<button class="sact2" data-act="stopPick">${ic("clock")}Autre horaire</button>` : ""}</div>`;
}

/** Fiche d'un arrêt : passer des passages en direct aux horaires prévus d'un autre jour ou d'une autre heure */
function whenControl(s: Stop): string {
  const o = S.overlay?.k === "stop" ? S.overlay : null;
  if (!o || !(quayOf(s) || AUTONOMOUS && s.sncf)) return "";
  if (o.pick) {
    const d = new Date(o.draft ?? o.at ?? Date.now() + 3600_000), pad = (n: number): string => String(n).padStart(2, "0");
    const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return `<div class="whenbox"><b>Horaires prévus</b><div class="wrow"><input type="date" id="sdate" value="${date}"><input type="time" id="stime" value="${time}"></div>
      <div class="wbt"><button class="ghost" data-act="stopNow">Annuler</button><button class="go" data-act="stopAt">Afficher</button></div></div>`;
  }
  if (o.at) {
    const day = new Date(o.at).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
    return `<div class="whenbox on">${ic("clock")}<span><b>Horaires prévus</b><small>${esc(day)} à partir de ${hm(o.at)}</small></span>
      <span class="wb"><button class="pill" data-act="stopPick">Changer</button><button class="pill" data-act="stopNow">Direct</button></span></div>`;
  }
  return "";   // le bouton « Autre horaire » est dans la barre d'actions de la fiche
}

/** Horaires prévus d'un arrêt : une ligne par ligne et direction, avec les heures de passage */
export function plannedBoard(name: string, list: PlannedDeparture[], at: number): string {
  const rows = new Map<string, { line: string; dest: string; t: number[] }>();
  for (const d of list.filter(x => x.t >= at - 60_000).sort((a, b) => a.t - b.t)) {
    const k = d.line + "|" + d.dest;
    (rows.get(k) ?? rows.set(k, { line: d.line, dest: d.dest, t: [] }).get(k)!).t.push(d.t);
  }
  if (!rows.size) return '<div class="empty" style="padding:24px">Aucun passage prévu à cette heure</div>';
  const body = [...rows.values()].map(r => `<div class="lb-r" role="button" tabindex="0" data-line="${esc(r.line)}" aria-label="Ligne ${esc(r.line)} vers ${esc(r.dest)}">${lineChip(r.line, true)}<span class="lb-d"><b>${esc(r.dest)}</b><small>${r.t.slice(1, 5).map(hm).join(" · ")}</small></span><span class="lb-m">${hm(r.t[0])}</span></div>`).join("");
  return `<div class="lboard"><div class="lb-h"><span><b>${esc(name)}</b></span></div>${body}</div>`;
}

export function overlayStop(id: string, allowPlan = true): string {
  const s = stopById(id);
  if (!s) return "";
  const fav = S.fav.includes(id);
  return `<div class="overlay">${bar(s.name)}
   <main><div class="pad"><div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:14px"><span style="display:flex;align-items:center;gap:8px;font-weight:700;flex:1">${markerIcon(kindOfStop(s), 30)}${esc(stopLabel(s))}</span><span style="flex:1;display:flex;gap:6px;flex-wrap:wrap${s.lines.length > 5 ? ";order:3;flex-basis:100%" : ""}">${s.lines.slice(0, 12).map(l => lineChip(l, true)).join("")}</span>
   <button class="star ${fav ? "on" : ""}" data-fav="${esc(id)}" aria-label="Favori">${ic("heart")}</button></div>
   ${elevatorNotice(s.name)}${reportsBlock(id)}
   ${s.sncf && CONTREMARQUE_TER.has(s.sncf) ? ctmBadge() : ""}
   ${stopActions(s, allowPlan)}${whenControl(s)}<div id="stopdeps"></div>
   ${S.overlay?.k === "stop" && S.overlay.rep ? "" : `<button class="whenlink sreport" data-act="report">${ic("bell")}Signaler un problème à cet arrêt</button>`}</div></main></div>`;
}

export function overlayMsgs(): string {
  if (AUTONOMOUS ? !ONLINE_SERVICES : !CONFIG.CTS_TRAFFIC) return `<div class="overlay">${bar("Infos trafic")}<main><div class="pad"><div class="empty">Infos trafic indisponibles.</div></div></main></div>`;
  const elev = MESSAGES.filter(isElevatorMsg);
  const dis = MESSAGES.filter(m => m.channel === "disruption" && !isElevatorMsg(m)), works = MESSAGES.filter(m => m.channel === "works" && !isElevatorMsg(m));
  const empty = !navigator.onLine ? "Infos trafic indisponibles hors connexion." : MSG_STATE.status === "loading" ? "Chargement…" : MSG_STATE.status === "error" ? "Infos trafic indisponibles pour le moment." : "Aucune perturbation signalée.";
  return `<div class="overlay">${bar("Infos trafic")}<main><div class="pad">
    ${MSG_STATE.status === "error" && MESSAGES.length && MSG_STATE.at ? `<p class="src">Dernières infos reçues à ${hm(MSG_STATE.at)}. Actualisation indisponible.</p>` : ""}
    ${elev.length ? `<div class="sub" style="margin-top:4px">${ic("access", 'width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" style="vertical-align:-3px;margin-right:4px"')}Ascenseurs et escaliers mécaniques</div>${elev.map(m => msgCard(m)).join("")}` : ""}
    ${dis.length ? `<div class="sub"${elev.length ? "" : ' style="margin-top:4px"'}>Incidents en cours</div>${dis.map(m => msgCard(m)).join("")}` : ""}
    ${works.length ? `<div class="sub">Travaux et changements</div>${works.map(m => msgCard(m)).join("")}` : ""}
    ${MESSAGES.length ? "" : `<div class="empty">${empty}</div>`}
    ${AUTONOMOUS ? "" : `<button class="go" data-act="prefs" style="margin:6px 0 12px">🔔 ${S.alerts.enabled ? "Gérer mes alertes" : "Recevoir une alerte en cas de perturbation"}</button>`}
    <small style="color:var(--mute);display:block">Source : CTS, infos trafic en temps réel (mises à jour toutes les 5 minutes).</small></div></main></div>`;
}

const ext = (href: string, label: string, sub: string, icon: IconName): string =>
  `<a class="box hlink" href="${esc(href)}" target="_blank" rel="noopener noreferrer"><span class="hl-i">${ic(icon)}</span><span style="flex:1"><b>${esc(label)}</b><small>${esc(sub)}</small></span>${ic("chev", 'width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"')}</a>`;
const act = (a: string, label: string, sub: string, icon: IconName): string =>
  `<button class="box hlink" data-act="${a}"><span class="hl-i">${ic(icon)}</span><span style="flex:1;text-align:left"><b>${esc(label)}</b><small>${esc(sub)}</small></span>${ic("chev", 'width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"')}</button>`;

/** « Mon compte » : Kumm ne demande aucun compte ; tout reste sur le téléphone. Le compte Badgéo se gère chez la CTS. */
export function overlayAccount(): string {
  return `<div class="overlay">${bar("Mon compte")}<main><div class="pad">
    <div class="box" style="display:block;margin-bottom:16px"><b>Pas besoin de compte</b><p style="margin:6px 0 0;color:var(--mute)">Les favoris, les alertes et les réglages restent sur l’appareil. Kumm ne demande ni nom, ni adresse e-mail, ni mot de passe.</p></div>
    ${act("favs", "Mes arrêts favoris", `${S.fav.length} arrêt${S.fav.length > 1 ? "s" : ""} affiché${S.fav.length > 1 ? "s" : ""} à l’accueil`, "heart")}
    ${act("prefs", "Alertes et réglages", S.alerts.enabled ? "Alertes trafic activées" : "Thème, alertes trafic, présentation", "sliders")}
    <div class="sub">Compte CTS (carte Badgéo, abonnements)</div>
    ${ext(isIOS() ? CTS_APP_IOS : CTS_APP_ANDROID, "Application officielle CTS", "Compte CTS, titres de transport et carte Badgéo", "ticket")}
  </div></main></div>`;
}

/** « FAQ / Contact » : questions fréquentes sur Kumm, contact de Kumm, et aide de la CTS pour les titres de transport */
export function overlayHelp(): string {
  const qa: [string, string][] = [
    ["Les horaires sont-ils en temps réel ?", "Consulter Réglages, puis À propos pour les sources et les dates de mise à jour des horaires."],
    ["La position des trams, bus et trains est-elle un GPS ?", "Non : elle est estimée d’après les horaires. Quand un voyageur partage son trajet, la position devient réelle pour tout le monde."],
    ["Comment aller quelque part ?", "Rechercher un arrêt, une adresse ou un lieu puis sélectionner « Naviguer » pour afficher les itinéraires en transports, à pied ou à vélo."],
    ["Kumm vend-il des billets ?", "Non. Les titres de transport s’achètent dans l’application officielle de la CTS, en agence ou dans les points de vente."],
    ["Mes données sont-elles collectées ?", "Non : pas de compte, pas de publicité, pas de pistage. Le détail est dans la page confidentialité."]
  ];
  return `<div class="overlay">${bar("FAQ et contact")}<main><div class="pad">
    ${qa.map(([q, a]) => `<details class="box faq"><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join("")}
    <div class="sub">Contacter Kumm</div>
    ${ext("mailto:" + KUMM_CONTACT + "?subject=Kumm", "Écrire à Kumm", KUMM_CONTACT + " · un bug, une idée, une question sur l’application", "mail")}
    <div class="sub">Titres de transport, carte Badgéo, réclamations</div>
    ${ext(CTS_FAQ, "Aide de la CTS", "Questions fréquentes sur le réseau et les abonnements", "help")}
    ${ext(CTS_CONTACT, "Contacter la CTS", "Pour tout ce qui concerne les titres de transport et le réseau", "phone")}
    <p class="src" style="margin-top:14px">Kumm est une application indépendante, non affiliée à la CTS.</p>
  </div></main></div>`;
}

/** Réglage d'un widget de l'écran d'accueil : arrêt (puis ligne et direction pour « Mon trajet »), ou station Vélhop / P+R */
export function overlayWidget(): string {
  const w = S.wsetup;
  if (!w) return "";
  const q = fold(w.q);
  const search = (ph: string): string => `<div class="search" style="margin-bottom:12px"><input id="wq" value="${esc(w.q)}" placeholder="${ph}" autocomplete="off"><span class="go">${ic("search")}</span></div>`;
  const title = w.type === "poi" ? "Widget Vélhop / P+R" : w.type === "stop" ? "Widget arrêt favori" : "Widget mon trajet";
  let body = "";
  if (w.type === "poi") {
    const list = POIS.filter(p => (p.kind === "velhop" || p.kind === "pr") && (!q || fold(p.name).includes(q))).sort((a, b) => a.name.localeCompare(b.name, "fr")).slice(0, 60);
    body = search("Station Vélhop ou parking relais…") + `<p style="color:var(--mute);margin-top:0">Sélectionner la station ou le parking à afficher sur l’écran d’accueil.</p>` +
      (list.map(p => `<button class="item" data-wpick="poi:${esc(p.id)}">${markerIcon(p.kind, 26)}<span>${esc(p.name)}<br><small style="color:var(--mute)">${esc(p.info ?? KINDS[p.kind].label)}</small></span></button>`).join("") || `<div class="empty">Aucun résultat</div>`);
  } else if (w.stop && w.deps && w.type === "stop") {
    // arrêt favori : une ou plusieurs directions (aucune cochée = toutes)
    const s = stopById(w.stop), sel = w.sel ?? [];
    body = `<p style="color:var(--mute);margin-top:0">${esc(s?.name ?? "")} : cochez les directions à afficher, ou gardez-les toutes.</p>` +
      w.deps.map((d, i) => `<button class="item wdir${sel.includes(i) ? " on" : ""}" data-wpick="dir:${i}" aria-pressed="${sel.includes(i)}"><span class="wck">${sel.includes(i) ? check() : ""}</span>${lineChip(d.line, true)}<span>vers <b>${esc(d.dest)}</b></span></button>`).join("") +
      `<button class="go" data-wpick="done:1" style="width:100%;margin-top:16px">${sel.length ? `Valider (${sel.length} direction${sel.length > 1 ? "s" : ""})` : "Afficher toutes les directions"}</button>`;
  } else if (w.stop && w.deps) {
    const s = stopById(w.stop);
    body = `<p style="color:var(--mute);margin-top:0">${esc(s?.name ?? "")} : sélectionner la ligne et la direction.</p>` +
      (w.deps.map((d, i) => `<button class="item" data-wpick="line:${i}">${lineChip(d.line, true)}<span>vers <b>${esc(d.dest)}</b></span></button>`).join("") || `<div class="empty">Aucun passage à cet arrêt pour le moment : une nouvelle tentative ou la sélection d’un autre arrêt est possible.</div>`);
  } else {
    const favs = S.fav.map(stopById).filter((s): s is Stop => !!s && (!q || fold(s.name).includes(q)));
    const others = q ? STOPS.filter(s => !S.fav.includes(s.id) && fold(s.name).includes(q)).sort((a, b) => a.name.localeCompare(b.name, "fr")).slice(0, 50) : [];
    const row = (s: Stop): string => `<button class="item" data-wpick="stop:${esc(s.id)}">${pinIcon()}<span>${esc(s.name)}</span><span class="ml">${s.lines.slice(0, 5).map(l => lineChip(l, true)).join("")}</span></button>`;
    body = search("Rechercher un arrêt…") + `<p style="color:var(--mute);margin-top:0">${w.type === "stop" ? "Sélectionner l’arrêt, puis les directions à afficher." : "Sélectionner l’arrêt de départ, puis la ligne et la direction."}</p>` +
      (favs.length ? `<div class="sub">Mes favoris</div>${favs.map(row).join("")}` : "") +
      (others.length ? `<div class="sub">Arrêts</div>${others.map(row).join("")}` : "") +
      (!favs.length && !others.length ? `<div class="empty">${q ? "Aucun arrêt trouvé" : "Tapez le nom d’un arrêt"}</div>` : "");
  }
  return `<div class="overlay">${bar(title)}<main><div class="pad">${body}</div></main></div>`;
}

/** Favoris : recherche d'un arrêt (sans accents ni majuscules), favoris actuels en haut, puis tous les arrêts par ordre alphabétique */
const FAV_MAX = 80;
export function overlayFavs(): string {
  const q = fold(S.favQ);
  const row = (s: Stop): string => `<div class="item"><span style="flex:1;min-width:0">${esc(s.name)}<span class="ml fl">${s.lines.slice(0, 5).map(l => lineChip(l, true)).join("")}</span></span><button class="star ${S.fav.includes(s.id) ? "on" : ""}" data-fav="${esc(s.id)}" aria-label="${S.fav.includes(s.id) ? "Retirer des favoris" : "Ajouter aux favoris"}">${ic("heart")}</button></div>`;
  const mine = S.fav.map(stopById).filter((s): s is Stop => !!s);
  const all = STOPS.filter(s => !S.fav.includes(s.id) && (!q || fold(s.name).includes(q))).sort((a, b) => a.name.localeCompare(b.name, "fr"));
  return `<div class="overlay">${bar("Mes arrêts favoris")}<main><div class="pad">
    <div class="search" style="margin-bottom:12px"><input id="fq" value="${esc(S.favQ)}" placeholder="Rechercher un arrêt…" autocomplete="off" enterkeyhint="search"><span class="go">${ic("search")}</span></div>
    <p style="color:var(--mute);margin-top:0">Le cœur ajoute l’arrêt à « Prochains passages ».</p>
    ${mine.length && !q ? `<div class="sub">Mes favoris</div>${mine.map(row).join("")}` : ""}
    <div class="sub">${q ? "Résultats" : "Tous les arrêts"}</div>
    ${all.length ? all.slice(0, FAV_MAX).map(row).join("") : `<div class="empty">Aucun arrêt pour « ${esc(S.favQ)} »</div>`}
    ${all.length > FAV_MAX ? `<p class="src" style="text-align:center;margin-top:12px">${all.length - FAV_MAX} autres arrêts : précisez la recherche.</p>` : ""}
  </div></main></div>`;
}

/* ============ PASSAGES ============ */
/** Direction choisie pour chaque ligne à chaque arrêt (« arrêt|ligne » → destination), gardée sur le téléphone */
const DIR_KEY = "dirPick";
let dirPick: Record<string, string> = {};
try { dirPick = JSON.parse(localStorage.getItem(DIR_KEY) ?? "{}") as Record<string, string>; } catch { /* stockage indisponible */ }
export function pickDir(key: string, dest: string): void {
  dirPick[key] = dest;
  try { localStorage.setItem(DIR_KEY, JSON.stringify(dirPick)); } catch { /* ignoré */ }
}

/** Une tuile par ligne et par arrêt : si la ligne part dans plusieurs directions, un sélecteur permet de choisir la sienne */
export function depCards(list: StopDeparture[], max = Infinity): string {
  const now = Date.now();
  const groups = new Map<string, { stop: StopDeparture["stop"]; line: string; dests: Map<string, number[]>; cx: Map<string, number[]>; rt: Map<string, Set<number>> }>();
  for (const { stop, d } of list) {
    const t = d.times.filter(x => x > now - 30000);
    if (!t.length) continue;
    const k = stop.id + "|" + d.line;
    const g = groups.get(k) ?? groups.set(k, { stop, line: d.line, dests: new Map(), cx: new Map(), rt: new Map() }).get(k)!;
    const rt = g.rt.get(d.dest) ?? new Set<number>();
    t.filter(time => liveDeparture(d, time)).forEach(time => rt.add(time));
    g.rt.set(d.dest, rt);
    const cx = (d.cancelled ?? []).filter(x => x > now - 60_000 && x < now + 3600_000);
    if (cx.length) g.cx.set(d.dest, [...(g.cx.get(d.dest) ?? []), ...cx].sort((a, b) => a - b));
    g.dests.set(d.dest, [...(g.dests.get(d.dest) ?? []), ...t].sort((a, b) => a - b));   // même direction sur deux quais : horaires réunis
  }
  const cards = [...groups].map(([k, g]) => {
    const dests = [...g.dests.keys()].sort((a, b) => a.localeCompare(b, "fr"));
    const soonest = [...g.dests].sort((a, b) => a[1][0] - b[1][0])[0][0];
    const dest = dirPick[k] && g.dests.has(dirPick[k]) ? dirPick[k] : soonest;
    return { k, g, dests, dest, t: g.dests.get(dest)!, first: g.dests.get(soonest)![0] };
  }).sort((a, b) => a.first - b.first);   // ordre selon le prochain départ de la ligne : la tuile ne bouge pas quand on change de direction
  const visible = cards.slice(0, max);
  const rows = visible.map(({ k, g, dests, dest, t }) => {
    const m = mins(t[0]), c = COLORS[g.line] ?? COLORS[lineLabel(g.line)] ?? "#999";
    const realtime = g.rt.get(dest)!;
    const picker = dests.length > 1
      // repère stable (data-scroll) : la position du sélecteur est gardée même si l'ordre des cartes change entre deux redessins
      ? `<div class="dirs${dests.length > 2 ? " many" : ""}" role="group" aria-label="Direction" data-scroll="dirs-${esc(k)}">${dests.map(x =>
          `<button data-dirk="${esc(k)}" data-dirv="${esc(x)}" class="${x === dest ? "on" : ""}" aria-pressed="${x === dest}">${esc(x)}</button>`).join("")}</div>`
      : "";
    // toute la carte ouvre l'arrêt au toucher ; pour le clavier et le lecteur d'écran, c'est le nom de l'arrêt (un vrai bouton,
    // les sélecteurs de direction ne peuvent pas être dans un autre bouton)
    return `<div class="dep" style="--lc:${c};--lt:${lineText(COLORS[g.line] ? g.line : lineLabel(g.line))}" data-stop="${esc(g.stop.id)}">
      <div class="h">${lineChip(g.line, true, hasAlert(g.line))}<b><button class="dlink" data-stop="${esc(g.stop.id)}">${esc(g.stop.name)}</button></b><span class="t ${m < 2 ? "soon" : ""}">${m < 1 && realtime.has(t[0]) ? "À quai" : m + " min"}${realtime.has(t[0]) ? live : ""}</span></div>
      ${picker}
      ${g.cx.get(dest)?.length ? `<div class="cxl">Supprimé : ${g.cx.get(dest)!.slice(0, 3).map(x => hm(x)).join(", ")}</div>` : ""}
      ${picker && t.length < 2 ? "" : `<div class="f">${picker
        // la direction est déjà dans le sélecteur : seulement les passages suivants
        ? `<span>Ensuite</span>`
        : `<span>${ic(lineKind(g.line) === "ter" ? "train" : isTram(g.line) ? "tram" : "bus", 'width="22" height="22" fill="none" stroke="#999" stroke-width="1.800"')} vers <span class="to"><b>${esc(dest)}</b></span></span>`}<span style="white-space:nowrap">${t.slice(1, 3).map(x => `<span class="n">${mins(x)} min${realtime.has(x) ? live : ""}</span>`).join("")}</span></div>`}</div>`;
  });
  return rows.length ? rows.join("") : '<div class="empty" style="padding:24px">Aucun passage prévu pour le moment</div>';
}

/** Choix du délai de l'alerte avant un passage (fenêtre ouverte par la cloche d'un départ) */
export function arrivalPicker(p: { line: string; dest: string; at: number; times: number[]; stopId: string }): string {
  const left = Math.round((p.at - Date.now()) / 60_000);
  // quel passage : le prochain ou un des suivants
  const which = p.times.length > 1 ? `<div class="leads which">${p.times.map(t => `<button class="lead${t === p.at ? " on" : ""}" data-arrat="${t}">${hm(t)}</button>`).join("")}</div>` : "";
  const on = arrivals().find(a => arrivalKey(a) === `${p.stopId}|${p.line}|${p.dest}`);
  const leads = [1, 2, 3, 5, 10, 15].map(l => `<button class="lead${on?.lead === l ? " on" : ""}" data-arrlead="${l}"${l >= left ? " disabled" : ""}>${l} min</button>`).join("");
  return `<div class="modal"><div class="dlg arrdlg"><h4>${lineChip(p.line, true)} vers ${esc(p.dest)}</h4>
    ${which ? `<p>Passage :</p>${which}` : ""}
    <p>Passage à <b>${hm(p.at)}</b> (dans ${Math.max(0, left)} min), suivi en temps réel. Me prévenir :</p>
    <div class="leads">${leads}</div><small class="src">avant le passage${left <= 1 ? " · passage trop proche. Sélectionner un passage suivant" : ""}</small>
    <div class="bt">${on ? '<button data-arrlead="del">Annuler l’alerte</button>' : ""}<button data-arrlead="x">Fermer</button></div></div></div>`;
}

/** Départs d'un arrêt façon écran en station : une ligne par ligne et direction, prochain passage en grand, le suivant à côté */
export function departureBoard(name: string, list: StopDeparture[], max = 16, stopId = ""): string {
  const now = Date.now();
  const rows = new Map<string, { line: string; dest: string; t: number[]; cx: number[]; rt: Set<number> }>();
  for (const { d } of list) {
    const k = d.line + "|" + d.dest;
    const r = rows.get(k) ?? rows.set(k, { line: d.line, dest: d.dest, t: [], cx: [], rt: new Set() }).get(k)!;
    r.t.push(...d.times.filter(x => x > now - 30000));
    d.times.filter(t => liveDeparture(d, t)).forEach(t => r.rt.add(t));
    r.cx.push(...(d.cancelled ?? []).filter(x => x > now - 60_000 && x < now + 3600_000));
  }
  const list2 = [...rows.values()].filter(r => r.t.length || r.cx.length).map(r => ({ ...r, t: r.t.sort((a, b) => a - b) })).sort((a, b) => (a.t[0] ?? Infinity) - (b.t[0] ?? Infinity)).slice(0, max);
  if (!list2.length) return '<div class="empty" style="padding:24px">Aucun passage prévu pour le moment</div>';
  const body = list2.map(r => {
    const m = r.t[0] === undefined ? null : mins(r.t[0]), n = r.t[1] !== undefined ? mins(r.t[1]) : null;
    const realtime = r.rt.has(r.t[0]);
    // cloche : « prévenez-moi avant ce passage » (délai au choix) ; allumée si une alerte est en cours
    const on = stopId && arrivals().some(a => arrivalKey(a) === `${stopId}|${r.line}|${r.dest}`);
    const bell = AUTONOMOUS ? `<button class="lb-bell" disabled title="Bientôt disponible" aria-label="Alerte en temps réel : Bientôt disponible">${ic("bell")}</button>` : stopId && CONFIG.CTS_REALTIME && r.t.length ? `<button class="lb-bell${on ? " on" : ""}" data-arr="${esc(`${r.line}|${r.dest}|${r.t.slice(0, 3).join(",")}`)}" aria-label="Me prévenir avant le passage">${ic("bell")}</button>` : "";
    return `<div class="lb-r" data-line="${esc(r.line)}">${lineChip(r.line, true, hasAlert(r.line))}<span class="lb-d"><b><button class="dlink" data-line="${esc(r.line)}">${esc(r.dest)}</button></b>${r.cx.length ? `<small class="lb-x">Supprimé : ${r.cx.slice(0, 2).map(x => hm(x)).join(", ")}</small>` : n !== null ? `<small>puis ${n} min${r.rt.has(r.t[1]) ? live : ""}</small>` : ""}</span>${m === null ? "" : m < 1 && realtime ? `<span class="lb-m q">À quai${live}</span>` : `<span class="lb-m">${m}<small>min</small>${realtime ? live : ""}</span>`}${bell}</div>`;
  }).join("");
  // forme « Alsace » : un tram ou un bus à quai, ça s'annonce (« Viens, le tram est là ! »)
  const first = list2[0], here = first.rt.has(first.t[0]) && ELSASS() && mins(first.t[0]) < 1
    ? `<div class="kummbar">${ic("tram")}<span><b>Kumm, dr ${isTram(first.line) ? "Tram" : "Bus"} isch do !</b>${esc(lineLabel(first.line))} vers ${esc(first.dest)}, à quai.</span></div>` : "";
  return `${here}<div class="lboard"><div class="lb-h"><span><b>${esc(name)}</b></span><span class="lb-clock">${hm(now)}</span></div>${body}</div>`;
}

/** Tableau des départs d'une gare, comme sur les écrans en gare : heure prévue, retard ou suppression, destination, numéro du train */
/** Explication de la contremarque TER (fenêtre ouverte depuis « Accessible avec Badgéo ») */
export function contremarqueInfo(): { t: string; p: string; b: string[] } {
  const gares = TER_STATIONS_EMS.filter(s => CONTREMARQUE_TER.has(s.uic)).map(s => esc(s.name)).join(", ");
  return {
    t: "Le TER avec la carte Badgéo",
    p: `Avec un abonnement CTS et la <b>contremarque TER</b>, les trajets en TER entre les gares de l’Eurométropole sont inclus.
      <br><br><b>Gares concernées :</b> ${gares}.
      <br><br><b>Pour l’obtenir :</b> gratuite pour les habitants de l’Eurométropole, dans l’espace client CTS (« Voyager sur TER sans surcoût ») ou en agence, avec un justificatif de domicile et la carte Badgéo. Sa validité correspond à celle de l’abonnement.
      <br><br>* Pas valable vers Kehl ni au-delà de l’Eurométropole. Sans abonnement : ticket Alsa+ 24H EMS. Conditions de la CTS, à vérifier sur son site.`,
    b: ["OK"]
  };
}

/** « Accessible avec Badgéo » : ouvre l'explication de la contremarque TER */
const ctmBadge = (small = false): string =>
  `<button class="ctm${small ? " sm" : ""}" data-act="contremarque">${ic("ticket")}Accessible avec Badgéo<sup>*</sup></button>`;

export function trainBoard(list: TrainDeparture[], max = 15, title = "Trains au départ", sub = "", stopId?: string, uic?: string): string {
  const now = Date.now();
  const rows = list.filter(t => t.t > now - 60_000).slice(0, max).map(t => {
    const late = !t.cancelled && (t.delay ?? 0) >= 60, m = mins(t.t);
    // heure prévue (barrée si retard, avec l'heure réelle), numéro du train, puis l'état
    const time = late ? `<s>${hm(t.aim)}</s> ${hm(t.t)}` : hm(t.aim);
    const state = t.cancelled ? '<em class="x">Supprimé</em>'
      : late ? `<em class="late">+${Math.round(t.delay! / 60)} min</em>`
      : t.delay !== undefined ? '<em class="ok">À l’heure</em>' : "";
    return `<div class="lb-r ter${t.cancelled ? " off" : ""}"><span class="ln sm" style="background:#7B1FA2;color:#fff">TER</span>
      <span class="lb-d"><b>${esc(t.dest)}</b><small>${time} · n° ${esc(t.num)}${state ? " · " + state : ""}</small></span>
      ${t.cancelled ? "" : !AUTONOMOUS && m < 1 ? '<span class="lb-m q">À quai</span>' : `<span class="lb-m">${m}<small>min</small></span>`}</div>`;
  });
  if (!rows.length && title === "Trains au départ") return '<div class="empty" style="padding:24px">Aucun train au départ dans les 4 prochaines heures</div>';
  if (!rows.length) rows.push('<div class="lb-r ter"><span class="lb-d"><small>Aucun train dans les 4 prochaines heures</small></span></div>');
  // dans « À proximité » : toucher le nom de la gare ouvre sa fiche
  return `<div class="lboard"><div class="lb-h"${stopId ? ` data-stop="${esc(stopId)}" role="button"` : ""}><span>${sub ? `<small>${esc(sub)}</small>` : ""}<b>${esc(title)}</b>${uic && CONTREMARQUE_TER.has(uic) ? ctmBadge(true) : ""}</span><span class="lb-clock">${hm(now)}</span></div>${rows.join("")}</div>`;
}

/** Onglets des départs d'un arrêt desservi par plusieurs modes */
export function stopTabs(modes: readonly ("tram" | "bus" | "ter")[], cur: "tram" | "bus" | "ter" | null): string {
  const lab = { tram: "Tram", bus: "Bus", ter: "Train" } as const, icn = { tram: "tram", bus: "bus", ter: "train" } as const;
  return `<div class="seg stabs"><button data-smode="" class="${cur ? "" : "on"}">${ic("bus")}Tous</button>${modes.map(m =>
    `<button data-smode="${m}" class="${cur === m ? "on" : ""}">${ic(icn[m])}${lab[m]}</button>`).join("")}</div>`;
}

/** Fiche d'un arrêt : infos trafic qui le concernent (un arrêt sans passage est souvent un arrêt non desservi) */
export function stopNotice(s: { name: string; lines: string[]; sncf?: string }, noDeparture = false): string {
  if (s.sncf && !isHub(s)) return "";   // gare SNCF seule : les infos trafic de la CTS ne la concernent pas
  let list = messagesForStop(s.name).filter(m => !isElevatorMsg(m));   // ascenseurs : bandeau à part en haut de la fiche
  if (noDeparture) {
    // aucun passage : on montre aussi les infos trafic des lignes de l'arrêt (ex. réseau tram interrompu), qui ne citent pas
    // forcément son nom ; incidents comme changements prévus (la CTS classe « réseau tram interrompu » dans les seconds).
    // Station de tram dont les lignes ne sont pas encore connues : lignes de tram A à F.
    const lines = s.lines.length ? s.lines.map(l => lineLabel(l)) : kindOfStop(s) === "tram" ? TRAMS : [];
    const cited = new Set(list);
    const score = (m: typeof MESSAGES[number]): number => m.lines.filter(l => lines.includes(lineLabel(l))).length + (cited.has(m) ? 1 : 0);
    list = MESSAGES.filter(m => score(m) > 0).sort((a, b) => score(b) - score(a));
  }
  return list.slice(0, noDeparture ? 4 : 3).map(m => `<button class="stopnote" data-act="msgs">
      <span class="sn-i">!</span><span><b>${esc(m.title)}</b>${m.period ? `<small>${esc(m.period)}</small>` : ""}${m.lines.length ? `<span class="sn-l">${m.lines.slice(0, 6).map(l => lineChip(l, true)).join("")}</span>` : ""}</span></button>`).join("");
}

export function debugBox(): string {
  if (CONFIG.USE_MOCK || (!debug.last.length && !debug.info)) return "";
  const txt = esc(JSON.stringify({ arret: debug.info, essais: debug.last }).slice(0, 2000));
  return `<details style="margin-top:12px"><summary style="color:var(--mute)">Détails techniques</summary><pre style="white-space:pre-wrap;word-break:break-all;font-size:11px">${txt}</pre></details>`;
}

/* ============ RÉGLAGES ============ */
/** Lignes proposées pour les alertes : trams, lignes des arrêts favoris, lignes déjà choisies et lignes citées par les infos trafic */
function alertLineChoices(): string[] {
  const set = new Set<string>(ALL_LINES);
  S.fav.map(stopById).forEach(s => s?.lines.forEach(l => set.add(lineLabel(l))));
  S.alerts.lines.forEach(l => { if (l !== "*") set.add(l); });
  MESSAGES.forEach(m => m.lines.forEach(l => set.add(l)));
  return [...set].sort((a, b) => lineOrder(a).localeCompare(lineOrder(b))).slice(0, 60);
}

function alertSettings(): string {
  const a = S.alerts, all = a.lines.includes("*");
  const chips = ["*", ...alertLineChoices()].map(l => {
    const on = l === "*" ? all : !all && a.lines.includes(l);
    return `<button class="achip${on ? " on" : ""}" data-aline="${esc(l)}" aria-pressed="${on}">${l === "*" ? "Toutes" : lineChip(l, true)}</button>`;
  }).join("");
  return `<button class="row-switch" data-alerts="works" style="margin-top:8px"><span>Aussi les travaux et changements prévus</span><span class="switch ${a.works ? "on" : ""}"></span></button>
    <div class="sub" style="font-size:13px;margin:14px 0 4px">Lignes suivies</div>
    <div class="alines">${chips}</div>
    <small class="src" style="display:block;margin-top:8px">${NATIVE
      ? "Notifications envoyées par le serveur Kumm dès qu'une perturbation est publiée par la CTS (en général moins de 2 minutes), même application fermée."
      : "Version web : les alertes n'arrivent que tant que la page est ouverte. Avec l'application Android, elles arrivent à tout moment."}</small>`;
}
const check = (): string => '<svg viewBox="0 0 24 24"><path d="m5 12 5 5 9-10"/></svg>';

/** Aperçu miniature de l'accueil de Kumm dans un thème, une couleur et une forme donnés (couleurs : themes.ts) */
/** Couleurs de la forme « Papier » avec le thème automatique (mêmes valeurs que style.css) */
const PAPER_TOKENS: Record<"light" | "dark", Tokens> = {
  light: { bg: "#F3F0E8", card: "#FBFAF6", ink: "#15201B", mute: "#5E6A63", line: "#D9D4C7", chip: "#E8E3D7", dark: false },
  dark: { bg: "#141714", card: "#1B1F1B", ink: "#ECE8DD", mute: "#9BA49D", line: "#2C322D", chip: "#232823", dark: true }
};

/** Couleurs de la forme « Alsace » avec le thème automatique (mêmes valeurs que style.css) */
const ELSASS_TOKENS: Record<"light" | "dark", Tokens> = {
  light: { bg: "#FBF8F4", card: "#FFFFFF", ink: "#231A16", mute: "#6F625B", line: "#ECE4DC", chip: "#F3ECE6", dark: false },
  dark: { bg: "#17110F", card: "#221A17", ink: "#F4ECE6", mute: "#B3A49B", line: "#3A2E29", chip: "#2E2420", dark: true }
};

/** Couleurs de la forme « Plans » avec le thème automatique (mêmes valeurs que style.css) */
const PLANS_TOKENS: Record<"light" | "dark", Tokens> = {
  light: { bg: "#F2F2F7", card: "#FFFFFF", ink: "#111114", mute: "#6C6C70", line: "#E2E2E7", chip: "#E9E9EE", dark: false },
  dark: { bg: "#000000", card: "#1C1C1E", ink: "#F2F2F7", mute: "#A1A1A8", line: "#38383A", chip: "#2C2C2E", dark: true }
};

function miniApp(theme: Theme, accent: Accent, ui: Ui): string {
  const one = (th: Exclude<Theme, "auto">): string => {
    // forme « Papier » en automatique : ses propres couleurs papier (clair) et encre (sombre), comme dans style.css
    const paper = ui === "papier" && theme === "auto", plans = ui === "ios" && theme === "auto", elsass = ui === "elsass" && theme === "auto";
    const sc = th === "dark" ? "dark" : "light";
    const t = paper ? PAPER_TOKENS[sc] : plans ? PLANS_TOKENS[sc] : elsass ? ELSASS_TOKENS[sc] : THEME_TOKENS[th];
    const a0 = ACCENT_TOKENS[accent][t.dark ? "dark" : "light"];
    const a: [string, string, string, string] = paper && accent === "green" ? (t.dark ? ["#7BD8A6", "#141714", "#141714", "#1F2A23"] : ["#1A6B4A", "#F3F0E8", "#F3F0E8", "#E1E8DC"])
      : elsass && accent === "green" ? (t.dark ? ["#F0806C", "#17110F", "#17110F", "#3A221D"] : ["#B23A2B", "#FBF8F4", "#FBF8F4", "#F6E3DE"])
      : plans && accent === "green" ? (t.dark ? ["#4A8EF5", "#000000", "#000000", "#16294A"] : ["#155BD0", "#F2F2F7", "#F2F2F7", "#E3ECFB"]) : a0;
    const [ha, hb] = t.head ?? [a[1], a[2]];
    const vars = `--m-bg:${t.bg};--m-card:${t.card};--m-ink:${t.ink};--m-mute:${t.mute};--m-line:${t.line};--m-chip:${t.chip};--m-a:${a[0]};--m-ha:${ha};--m-hb:${hb};--m-soft:${a[3]}`;
    const chip = (l: string): string => `<span class="mc" style="background:${COLORS[l]};color:${lineText(l)}">${l}</span>`;
    return `<div class="mini ui-${ui}${th === "contrast" ? " hc" : ""}" style="${vars}" aria-hidden="true">
      <div class="m-head"><span><small>Mardi 28 octobre</small><b>${ui === "elsass" ? "Güete Owe !" : "Bonsoir"}</b></span><i></i><i></i></div>
      ${ui === "elsass" ? TOWN.replaceAll("kumm-hand", "kumm-hand-preview") : ""}
      <div class="m-go"><small>NAVIGUER</small><b>Choisir une destination</b></div>
      <div class="m-row"><div class="m-tile"><b>★ Homme de Fer</b><p>${chip("A")}<span>Illkirch</span><em>2′</em></p><p>${chip("D")}<span>Kehl</span><em>5′</em></p></div>
        <div class="m-tile"><b>★ République</b><p>${chip("B")}<span>Hoenheim</span><em>3′</em></p><p>${chip("E")}<span>Robertsau</span><em>6′</em></p></div></div>
      ${STATIC_SITE ? "" : `<div class="m-row"><div class="m-tile m-alert"><b>INFO TRAFIC</b><p><span>Ligne C : travaux</span></p></div><div class="m-tile m-bike"><b>VÉLHOP</b><p class="m-n">7 <span>vélos</span></p></div></div>`}

    </div>`;
  };
  const inner = one(theme === "auto" ? (document.documentElement.dataset.scheme === "dark" ? "dark" : "light") : theme);
  return `<span class="mini-wrap" aria-hidden="true">${inner}</span>`;
}

export function overlayLook(): string {
  const p = S.prefs;
  const themes = THEMES.map(t => `<button class="look-option" data-theme-pick="${t.id}" aria-pressed="${p.theme === t.id}">${t.label}</button>`).join("");
  const styles = UIS.map(u => `<button class="look-option look-style-option" data-ui-pick="${u.id}" aria-pressed="${p.ui === u.id}">${miniApp(p.theme, p.accent, u.id)}<span>${u.label}</span></button>`).join("");
  const accents = ACCENTS.map(a => {
    const label = accentLabel(a.id, p);
    const fromStyle = label !== a.label;
    return `<button class="acc${fromStyle ? " acc-default" : ""}${p.accent === a.id ? " on" : ""}" data-accent-pick="${a.id}" aria-pressed="${p.accent === a.id}"><span class="dot"${fromStyle ? "" : ` style="background:${a.color}"`} aria-hidden="true">${fromStyle ? ic("sliders") : check()}</span>${label}</button>`;
  }).join("");
  return `<div class="overlay">${bar("Apparence", "prefs")}<main><div class="pad look-page">
    <section class="look-section" aria-labelledby="look-style-title">
      <h2 id="look-style-title">Style des menus</h2>
      <div class="look-style-scroll" data-scroll="look-styles" role="group" aria-labelledby="look-style-title">${styles}</div>
    </section>
    <section class="look-section" aria-labelledby="look-colors-title">
      <h2 id="look-colors-title">Couleurs</h2>
      <div class="look-color-group" role="group" aria-labelledby="look-background-label">
        <h3 id="look-background-label">Fond de l’application</h3>
        <div class="look-options">${themes}</div>
      </div>
      <div class="look-color-group" role="group" aria-labelledby="look-accent-label">
        <h3 id="look-accent-label">Boutons et icônes</h3>
        <div class="accent-row">${accents}</div>
      </div>
      <button class="row-switch" data-darkmap="1" role="switch" aria-checked="${p.darkMap}"><span>Carte sombre avec les thèmes sombres</span><span class="switch ${p.darkMap ? "on" : ""}"></span></button>
      <button class="row-switch" data-retromap="1" role="switch" aria-checked="${p.retroMap}"><span>Carte rétro</span><span class="switch ${p.retroMap ? "on" : ""}"></span></button>
    </section>
  </div></main></div>`;
}

const CTS_DATE = new Intl.DateTimeFormat("fr-FR", { dateStyle: "long", timeZone: "Europe/Paris" });

export function overlaySettings(): string {
  const p = S.prefs;
  const t = THEMES.find(x => x.id === p.theme), u = UIS.find(x => x.id === p.ui);
  return `<div class="overlay">${bar("Réglages")}<main><div class="pad">
    <div class="sub" style="margin-top:4px">Affichage</div>
    <button class="look-link" data-act="look"><span><b>Apparence</b><small>${esc(t?.label ?? "")} · ${esc(u?.label ?? "")}</small></span>${ic("chev", 'width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"')}</button>
    <div class="sub">Accessibilité</div>
    <button class="row-switch" data-stepfree="1" role="switch" aria-checked="${!!p.stepFree}"><span>Itinéraires sans escaliers<br><small style="color:var(--mute)">Ascenseurs et rampes pour les correspondances ; les ascenseurs en panne sont signalés sur la fiche des stations</small></span><span class="switch ${p.stepFree ? "on" : ""}"></span></button>
    <button class="look-link" data-act="about"><span><b>À propos</b><small>Version, sources des données et contact</small></span>${ic("chev", 'width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"')}</button>
    ${STATIC_SITE ? "" : `<div class="sub">Alertes trafic</div>
    <button class="row-switch" data-alerts="toggle" ${CONFIG.CTS_TRAFFIC ? "" : "disabled"}><span>Me prévenir des perturbations<br><small style="color:var(--mute)">${!CONFIG.CTS_TRAFFIC ? "Bientôt disponible" : NATIVE && !PUSH_READY ? "Indisponible dans cette version de l'application" : "Une notification pour chaque nouvel incident sur les lignes suivies"}</small></span><span class="switch ${S.alerts.enabled ? "on" : ""}"></span></button>
    ${CONFIG.CTS_TRAFFIC && S.alerts.enabled ? alertSettings() : ""}`}
    ${NATIVE || STATIC_SITE ? "" : `<a class="ghost" href="/deconnexion" style="display:block;text-align:center;text-decoration:none;margin-top:10px">Se déconnecter</a>`}
  </div></main></div>`;
}

export function overlayAbout(): string {
  const ctsDate = Date.parse(LOCAL_STATUS.cts?.modified ?? "");
  const ctsDateLabel = Number.isFinite(ctsDate) ? CTS_DATE.format(ctsDate) : "indisponible";
  return `<div class="overlay">${bar("À propos", "prefs")}<main><div class="pad">
    <div class="box" style="display:block"><div class="about"><img src="/favicon.svg" width="52" height="52" alt=""><div><b>Kumm · version ${VERSION}</b><div class="src" style="margin-top:2px">Transports de Strasbourg</div></div></div>
      <div class="src">Horaires théoriques et arrêts : CTS / Eurométropole de Strasbourg · Licence Ouverte 2.0 <a href="https://transport.data.gouv.fr/datasets/donnees-theoriques-gtfs-et-temps-reel-siri-lite-du-reseau-cts" target="_blank" rel="noopener noreferrer">Source</a><br>
      ${AUTONOMOUS ? `Dernière mise à jour des horaires théoriques CTS : ${ctsDateLabel}<br>` : ""}
      Temps réel des bus et trams : <a href="https://www.cts-strasbourg.eu/fr/open-data/index.html" target="_blank" rel="noopener noreferrer">Compagnie des Transports Strasbourgeois (CTS Open Data)</a>${lastCtsDepartureUpdate ? ` · Dernière mise à jour le ${CTS_UPDATED.format(lastCtsDepartureUpdate)}` : ""}.<br>
      Le signal à côté des minutes indique un passage suivi en temps réel. En l’absence de données en direct, Kumm affiche les horaires théoriques disponibles.<br>
      Parkings relais et places : Eurométropole de Strasbourg (open data, Licence Ouverte)<br>${STATIC_SITE ? "" : "Vélhop : flux GBFS nextbike / Eurométropole<br>"}Véloparks : CTS et Strasbourg Mobilités<br>Cartes et marche à pied : © contributeurs OpenStreetMap<br>Fond de carte : OpenFreeMap, © OpenMapTiles<br>Adresses : ${AUTONOMOUS ? '<a href="https://data.strasbourg.eu/explore/dataset/referentiel_adresse_eurometrostras/information/" target="_blank" rel="noopener noreferrer">Ville et Eurométropole de Strasbourg</a> · Licence Ouverte 2.0 · ' : ""}Base Adresse Nationale<br>Trajets : ${AUTONOMOUS ? "calcul local sur GTFS CTS / SNCF" : "Transitous (MOTIS)"}<br>Stations de tram : plan CartoMetro<br>Trains TER (gares, horaires théoriques) : SNCF open data ; voies ferrées : © contributeurs OpenStreetMap<br>Météo : Open-Meteo (CC BY 4.0)<br>Application indépendante, non affiliée à la CTS, à la SNCF ni à l’Eurométropole</div>
      <div class="src" style="margin-top:10px"><a href="mailto:${KUMM_CONTACT}">Contacter Kumm</a> · <a href="https://kumm.fr/mentions-legales.html" target="_blank" rel="noopener">Mentions légales</a> · <a href="https://kumm.fr/confidentialite.html" target="_blank" rel="noopener">Confidentialité</a></div></div>
    ${STATIC_SITE ? `<a href="https://github.com/Qoats/Kumm/releases" target="_blank" rel="noopener">Télécharger l’application Android (GitHub)</a>` : ""}
  </div></main></div>`;
}

// François SIROUX
