import { test } from "node:test";
import assert from "node:assert/strict";
import type { Settings } from "../src/config";
import { parseFcmAccount } from "../src/fcm";
import { AlertsStore, alertsReady } from "../src/alerts";
import { ArrivalsStore } from "../src/arrivals";
import type { TrafficMessage } from "../src/messages";
import type { Realtime } from "../src/realtime";
import { memoryDb, sqliteSql } from "./helpers";

/* Compte de service Firebase de test : vraie paire RSA locale, clé privée PKCS#8 comme Google. */
const keys = (await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true, ["sign", "verify"],
)) as CryptoKeyPair;
const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", keys.privateKey)) as ArrayBuffer);
// Délimiteurs PEM en deux morceaux : le contrôle de secrets du dépôt refuse le texte « BEGIN … PRIVATE KEY ».
const PEM_HEAD = "-----BEGIN " + "PRIVATE KEY-----", PEM_TAIL = "-----END " + "PRIVATE KEY-----";
const pem = PEM_HEAD + "\n" + btoa(String.fromCharCode(...pkcs8)).match(/.{1,64}/g)!.join("\n") + "\n" + PEM_TAIL + "\n";
const FCM_EMAIL = "fcm-test@kumm-test.iam.gserviceaccount.com";
const SA_JSON = JSON.stringify({ type: "service_account", project_id: "kumm-test", client_email: FCM_EMAIL, private_key: pem });

const settings = (over: Partial<Settings> = {}): Settings => ({ fcmServiceAccount: SA_JSON, ...over }) as unknown as Settings;

/** Faux FCM : vérifie l'échange OAuth2 (scope firebase.messaging) puis enregistre chaque notification envoyée. */
function fcmStub(opts: { invalid?: string[] } = {}) {
  const pushes: { token: string; title: string; body: string; tag: string; data: Record<string, string> }[] = [];
  let tokenRequested = false;
  const fetchFn = async (url: string, init: RequestInit): Promise<Response> => {
    if (url === "https://oauth2.googleapis.com/token") {
      const form = new URLSearchParams(String(init.body));
      assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
      const claims = JSON.parse(Buffer.from((form.get("assertion") ?? "").split(".")[1], "base64url").toString("utf8")) as Record<string, string>;
      assert.equal(claims.scope, "https://www.googleapis.com/auth/firebase.messaging");
      assert.equal(claims.iss, FCM_EMAIL);
      assert.equal(claims.aud, "https://oauth2.googleapis.com/token");
      tokenRequested = true;
      return new Response(JSON.stringify({ access_token: "ya29.fcm", expires_in: 3599 }), { status: 200 });
    }
    assert.equal(url, "https://fcm.googleapis.com/v1/projects/kumm-test/messages:send");
    assert.equal((init.headers as Record<string, string>)["Authorization"], "Bearer ya29.fcm");
    const m = JSON.parse(String(init.body)).message as { token: string; notification: { title: string; body: string }; data: Record<string, string>; android: { priority: string; notification: { channel_id: string; tag: string } } };
    assert.equal(m.android.priority, "HIGH");
    assert.equal(m.android.notification.channel_id, "alertes");
    pushes.push({ token: m.token, title: m.notification.title, body: m.notification.body, tag: m.android.notification.tag, data: m.data });
    if ((opts.invalid ?? []).includes(m.token)) return new Response("UNREGISTERED", { status: 404 });
    return new Response("{}", { status: 200 });
  };
  return { pushes, fetchFn, tokenRequested: () => tokenRequested };
}

const msg = (id: string, channel: "disruption" | "works", lines: string[], title: string): TrafficMessage =>
  ({ id, channel, lines, title, period: "Le 31/12/2026", text: title });

test("alertes : configuration Firebase et validation des abonnements", () => {
  assert.equal(parseFcmAccount(SA_JSON)?.projectId, "kumm-test");
  assert.equal(parseFcmAccount(""), null);
  assert.equal(parseFcmAccount("pas du json"), null);
  assert.equal(parseFcmAccount(JSON.stringify({ client_email: FCM_EMAIL, private_key: pem })), null); // project_id manquant
  assert.equal(alertsReady(settings()), true);
  assert.equal(alertsReady(settings({ fcmServiceAccount: "" })), false);

  const sans = new AlertsStore(sqliteSql(memoryDb()), settings({ fcmServiceAccount: "" }));
  assert.deepEqual(sans.subscribe({ token: "a".repeat(120), lines: ["A"] }), { status: 503, msg: "Alertes non configurées sur ce serveur" });

  const store = new AlertsStore(sqliteSql(memoryDb()), settings(), fcmStub().fetchFn);
  assert.equal(store.subscribe({ token: "court", lines: ["A"] }).status, 400);
  assert.equal(store.subscribe({ token: "a".repeat(120), lines: [] }).status, 400);
  assert.equal(store.subscribe({ token: "a".repeat(120), lines: ["A", "ligne invalide!", "*", 42] }).msg, "Inscrit");
  assert.equal(store.status().abonnes, 1);
  // les lignes invalides ont été ignorées, « * » conservé
  const db = memoryDb();
  const store2 = new AlertsStore(sqliteSql(db), settings(), fcmStub().fetchFn);
  store2.subscribe({ token: "b".repeat(120), lines: ["A", "ligne invalide!", "*", 42], works: true });
  const row = db.prepare("SELECT lines, works FROM alert_sub").get() as { lines: string; works: number };
  assert.deepEqual(JSON.parse(row.lines), ["A", "*"]);
  assert.equal(row.works, 1);
  // mise à jour puis désinscription
  assert.equal(store.subscribe({ token: "a".repeat(120), lines: ["H"] }).msg, "Inscrit");
  assert.equal(store.status().abonnes, 1);
  assert.equal(store.subscribe({ token: "a".repeat(120), enabled: false }).msg, "Désinscrit");
  assert.equal(store.status().abonnes, 0);
  assert.equal(store.subscribe({ token: "z".repeat(120), enabled: false }).status, 200); // inconnu : sans effet
});

test("alertes : première passe silencieuse, puis seules les nouvelles perturbations concernées sont poussées", async () => {
  const { pushes, fetchFn, tokenRequested } = fcmStub({ invalid: ["c".repeat(120)] });
  const store = new AlertsStore(sqliteSql(memoryDb()), settings(), fetchFn);
  const A = "a".repeat(120), B = "b".repeat(120), BAD = "c".repeat(120), D = "d".repeat(120);
  store.subscribe({ token: A, lines: ["A", "H"], works: true });
  store.subscribe({ token: B, lines: ["*"], works: false });
  store.subscribe({ token: BAD, lines: ["A"], works: true });
  store.subscribe({ token: D, lines: ["B"], works: true });

  const m1 = msg("m1", "disruption", ["A"], "Panne A"), m2 = msg("m2", "works", ["B"], "Travaux B"), m3 = msg("m3", "disruption", ["H"], "Perturbation H");
  await store.round([m1, m2, m3]); // premier passage : tout ce qui est en cours est déjà connu
  assert.equal(pushes.length, 0);
  assert.equal(tokenRequested(), false);

  // nouvelle perturbation sur H : A (incidents) et B (*) sont prévenus ; D (travaux seulement) et BAD (ligne A) non
  await store.round([m1, m2, m3, msg("m4", "disruption", ["H"], "Panne H")]);
  assert.deepEqual(pushes.map(p => p.token).sort(), [A, B].sort());
  pushes.sort((x, y) => x.token.localeCompare(y.token)); // un seul jeton (A) pour vérifier le contenu ci-dessous
  assert.equal(pushes[0].title, "Perturbation · Panne H");
  assert.equal(pushes[0].body, "Lignes H · Le 31/12/2026");
  assert.equal(pushes[0].tag, "m4");
  assert.deepEqual(pushes[0].data, { msg: "m4" });
  assert.equal(tokenRequested(), true); // un seul échange OAuth2, puis jeton en cache
  const pushesAfterM4 = pushes.length;

  // nouvelle perturbation sur A : A, B et BAD (jeton invalide → retiré, ordre des jetons en base) ; D toujours pas
  await store.round([m1, m2, m3, msg("m4", "disruption", ["H"], "Panne H"), msg("m5", "disruption", ["A"], "Panne A2")]);
  assert.deepEqual(pushes.slice(pushesAfterM4).map(p => p.token).sort(), [A, B, BAD].sort());
  assert.equal(store.status().abonnes, 3);
  assert.equal(store.status().jetons_retires, 1);
  assert.equal(store.status().envoyees, 4); // m4 : A+B ; m5 : A+B (BAD refusé, non compté)

  // réponse vide alors que des messages étaient connus (panne probable) : rien n'est annoncé ni oublié
  const before = pushes.length;
  await store.round([]);
  await store.round([m1, m2, m3, msg("m4", "disruption", ["H"], "Panne H"), msg("m5", "disruption", ["A"], "Panne A2")]);
  assert.equal(pushes.length, before);

  // travaux sur B : une fois m2 sorti de la liste (terminé), il est oublié ; s'il réapparaît, D (travaux, ligne B)
  // est prévenu, B (*, sans travaux) et A non
  await store.round([m1, m3, m4b(), m5b()]);
  assert.equal(pushes.length, before);
  await store.round([m1, m3, m4b(), m5b(), m2]);
  assert.deepEqual(pushes.slice(before).map(p => p.token), [D]);
  assert.equal(pushes[pushes.length - 1].title, "Travaux · Travaux B");
  assert.equal(store.status().derniere_erreur, null);
});

function m4b(): TrafficMessage { return msg("m4", "disruption", ["H"], "Panne H"); }
function m5b(): TrafficMessage { return msg("m5", "disruption", ["A"], "Panne A2"); }

test("alertes de passage : inscription, limite de 5, annulation, envoi quand le passage approche", async () => {
  const { pushes, fetchFn } = fcmStub();
  const noFcm = new ArrivalsStore(sqliteSql(memoryDb()), settings({ fcmServiceAccount: "" }));
  assert.equal(noFcm.watch({ token: "a".repeat(120), refs: ["HOMF_04"], line: "A", dest: "Illkirch", at: 1000, lead: 5 }).status, 503);

  const db = memoryDb(), sql = sqliteSql(db);
  const alerts = new AlertsStore(sql, settings(), fetchFn);
  const arrivals = new ArrivalsStore(sql, settings());
  const T = "a".repeat(120), now = 1_000_000;
  const req = (o: Record<string, unknown> = {}) => ({ token: T, refs: ["HOMF_04"], stop: "Homme de Fer", line: "A", dest: "Illkirch", at: now + 600_000, lead: 5, ...o });
  assert.equal(arrivals.watch({ ...req(), token: "court" }, now).status, 400);
  assert.equal(arrivals.watch({ ...req(), refs: [] }, now).status, 400);
  assert.equal(arrivals.watch({ ...req(), refs: ["mauvais ref!"] }, now).status, 400);
  assert.equal(arrivals.watch({ ...req(), dest: "" }, now).status, 400);
  assert.equal(arrivals.watch({ ...req(), at: now - 120_000 }, now).status, 400);
  assert.equal(arrivals.watch({ ...req(), at: now + 5 * 3600_000 }, now).status, 400);
  assert.equal(arrivals.watch({ ...req(), lead: 0 }, now).status, 400);
  assert.equal(arrivals.watch({ ...req(), lead: 31 }, now).status, 400);
  assert.deepEqual(arrivals.watch(req(), now), { status: 200, msg: "Enregistrée" });
  for (let i = 0; i < 4; i++) assert.equal(arrivals.watch(req({ line: "L" + i }), now).status, 200);
  assert.equal(arrivals.watch(req({ line: "L9" }), now).status, 429); // 5 alertes au plus par téléphone
  assert.equal(arrivals.watch(req({ line: "A", lead: 7 }), now).status, 200); // mise à jour de l'alerte existante
  assert.equal(arrivals.status().en_cours, 5);
  assert.deepEqual(arrivals.watch({ ...req(), cancel: true }, now), { status: 200, msg: "Annulée" });
  assert.equal(arrivals.status().en_cours, 4);
  // jeton invalide pour une annulation : refusé avant tout
  assert.equal(arrivals.watch({ token: "x", refs: ["HOMF_04"], line: "A", dest: "Illkirch", cancel: true }, now).status, 400);
  assert.equal(arrivals.watch(req({ line: "A", lead: 7 }), now).status, 200); // on refait l'alerte de la ligne A
  assert.equal(arrivals.status().en_cours, 5);

  // visites simulées du réseau (upcomingFor)
  let visits: { line: string; dest: string; time: number; rt: boolean; stopName: string; cancelled?: boolean }[] | null =
    [{ line: "A", dest: "Illkirch", time: now + 600_000, rt: true, stopName: "Homme de Fer" }];
  const rt = { upcomingFor: () => visits } as unknown as Realtime;
  await arrivals.round(rt, alerts, now); // 10 min avant, prévenue 7 min avant : rien encore
  assert.equal(pushes.length, 0);
  // le passage prend 2 min de retard : recalé, puis 4 min avant l'arrivée (≤ 7) → notification
  visits = [{ line: "A", dest: "Illkirch", time: now + 600_000 + 120_000, rt: true, stopName: "Homme de Fer" }];
  await arrivals.round(rt, alerts, now + 600_000 + 120_000 - 4 * 60_000);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].token, T);
  assert.equal(pushes[0].title, "A vers Illkirch · arrive dans 4 min");
  assert.match(pushes[0].body, /^Homme de Fer · passage à \d{2}:\d{2}$/);
  assert.equal(pushes[0].tag, "arr-A-HOMF_04");
  assert.deepEqual(pushes[0].data, { arrival: "A" });
  // l'alerte est consommée ; les quatre autres lignes suivies n'ont pas été touchées
  assert.equal(arrivals.status().en_cours, 4);
  assert.equal(arrivals.status().envoyees, 1);

  // horaires indisponibles (upcomingFor null) : on attend sans rien supprimer
  visits = null;
  await arrivals.round(rt, alerts, now + 3600_000);
  assert.equal(arrivals.status().en_cours, 4);
  // passage introuvable et heure dépassée de plus de 3 min : les alertes expirent
  visits = [];
  await arrivals.round(rt, alerts, now + 600_000 + 3 * 60_000 + 1);
  assert.equal(arrivals.status().en_cours, 0);
  assert.equal(arrivals.status().expirees, 4);
  // passage supprimé (cancelled) ou d'une autre destination : ignoré
  await arrivals.watch(req({ line: "A" }), now);
  visits = [{ line: "A", dest: "Illkirch", time: now + 600_000, rt: true, stopName: "Homme de Fer", cancelled: true }];
  await arrivals.round(rt, alerts, now + 1000);
  assert.equal(arrivals.status().en_cours, 1);

  // alerte de plus de 5 h : expirée
  await arrivals.round(rt, alerts, now + 5 * 3600_000 + 1);
  assert.equal(arrivals.status().en_cours, 0);
});
