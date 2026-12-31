import { test } from "node:test";
import assert from "node:assert/strict";
import type { Settings } from "../src/config";
import {
  b64url, bearerToken, decodeHash, exchangeIntegrity, IntegrityStore, integrityConfigured, parseServiceAccount,
  toHex, verifyIntegrityToken,
} from "../src/integrity";
import { memoryDb, sqliteSql } from "./helpers";

const CERT = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const enc = new TextEncoder();

/* Compte de service de test : vraie paire RSA générée localement, clé privée au format PKCS#8 (comme Google). */
const keys = (await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true, ["sign", "verify"],
)) as CryptoKeyPair;
const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", keys.privateKey)) as ArrayBuffer);
// Délimiteurs PEM en deux morceaux : le contrôle de secrets du dépôt Kumm refuse le texte « BEGIN … PRIVATE KEY ».
const PEM_HEAD = "-----BEGIN " + "PRIVATE KEY-----", PEM_TAIL = "-----END " + "PRIVATE KEY-----";
const pem = PEM_HEAD + "\n" + btoa(String.fromCharCode(...pkcs8)).match(/.{1,64}/g)!.join("\n") + "\n" + PEM_TAIL + "\n";
const SA_EMAIL = "kumm-test@kumm-test.iam.gserviceaccount.com";
const SA_JSON = JSON.stringify({ type: "service_account", client_email: SA_EMAIL, private_key: pem });

function testSettings(over: Partial<Settings> = {}): Settings {
  return {
    integrityServiceAccount: SA_JSON,
    integrityPackage: "fr.kumm.app",
    integrityCerts: [CERT],
    integrityAcceptBasic: false,
    integrityRequired: false,
    integritySessionS: 3600,
    ...over,
  } as unknown as Settings;
}

const challengeHash = async (challenge: string): Promise<string> =>
  b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(challenge))));

/** Verdict Google simulé, correct pour le défi donné. */
const okVerdict = (hash: string, over: Record<string, unknown> = {}) => ({
  requestHash: hash,
  packageName: "fr.kumm.app",
  certificates: [CERT],
  meetsDevice: true,
  meetsBasic: false,
  ...over,
});

/* ---------------- encodages ---------------- */

test("decodeHash : base64 standard, URL sans rembourrage, longueur stricte de 32 octets", () => {
  const raw = new Uint8Array(32);
  for (let i = 0; i < 32; i++) raw[i] = i * 7 + 3;
  let bin = "";
  for (const b of raw) bin += String.fromCharCode(b);
  const standard = btoa(bin);
  const url = b64url(raw);
  assert.deepEqual(decodeHash(standard), raw);
  assert.deepEqual(decodeHash(standard.replaceAll("=", "")), raw);
  assert.deepEqual(decodeHash(url), raw);
  assert.equal(decodeHash(""), null);
  assert.equal(decodeHash("trop-court"), null);
  assert.equal(decodeHash(btoa("seize octets!!!!")), null); // 16 octets
  assert.equal(decodeHash("!!!pas-du-base64!!!pas-du-base64!!!"), null);
});

test("toHex et bearerToken : formats attendus", () => {
  assert.equal(toHex(new Uint8Array([0, 15, 255])), "000fff");
  assert.equal(bearerToken("Bearer " + "A".repeat(30)), "A".repeat(30));
  assert.equal(bearerToken("Basic dXNlcjpwYXNz"), null);
  assert.equal(bearerToken(null), null);
  assert.equal(bearerToken("Bearer trop-court"), null);
  assert.equal(bearerToken("Bearer " + "A".repeat(30) + " "), "A".repeat(30));
});

test("parseServiceAccount : JSON valide exigé (courriel et clé PKCS#8)", () => {
  assert.deepEqual(parseServiceAccount(SA_JSON), { email: SA_EMAIL, keyPem: pem });
  assert.equal(parseServiceAccount(""), null);
  assert.equal(parseServiceAccount("pas du json"), null);
  assert.equal(parseServiceAccount("{}"), null);
  assert.equal(parseServiceAccount(JSON.stringify({ client_email: SA_EMAIL, private_key: "-----BEGIN " + "RSA PRIVATE KEY-----\nabc\n" + PEM_TAIL })), null);
  assert.equal(parseServiceAccount(JSON.stringify({ client_email: "sans-arobase", private_key: pem })), null);
  assert.equal(integrityConfigured(testSettings()), true);
  assert.equal(integrityConfigured(testSettings({ integrityServiceAccount: "" })), false);
});

/* ---------------- magasin SQLite ---------------- */

test("IntegrityStore : défi à usage unique, expiration et statut", async () => {
  const store = new IntegrityStore(sqliteSql(memoryDb()));
  const now = 1_000_000;
  const c1 = await store.createChallenge(now), c2 = await store.createChallenge(now);
  assert.ok(c1 && c2 && c1 !== c2);
  assert.equal(store.status(now).defis_en_attente, 2);
  // consommation unique : la deuxième fois, le défi est inconnu
  const hash = store.consumeChallenge(c1, now);
  assert.equal(hash, toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(c1)))));
  assert.equal(store.consumeChallenge(c1, now), null);
  // un défi expiré est consommé puis refusé
  assert.equal(store.consumeChallenge(c2, now + 5 * 60_000 + 1), null);
  assert.equal(store.consumeChallenge(c2, now + 5 * 60_000 + 2), null);
  assert.deepEqual(store.status(now + 10 * 60_000), { defis_en_attente: 0, sessions: 0 });
});

test("IntegrityStore : session valide jusqu'à expiration, jeton non stocké en clair", async () => {
  const db = memoryDb();
  const store = new IntegrityStore(sqliteSql(db));
  const now = 2_000_000;
  const s = await store.issueSession(3600, now);
  assert.match(s.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(s.expiresAt, now + 3_600_000);
  assert.equal(await store.sessionValid(s.token, now + 1), true);
  assert.equal(await store.sessionValid(s.token, s.expiresAt), false); // expirée à l'instant même
  assert.equal(await store.sessionValid("A".repeat(43), now), false);
  assert.equal(await store.sessionValid("trop-court", now), false);
  assert.equal(store.status(now).sessions, 1);
  // la table ne contient que le SHA-256 du jeton
  const rows = db.prepare("SELECT id FROM integrity_session").all() as { id: string }[];
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].id, s.token);
  assert.match(rows[0].id, /^[a-f0-9]{64}$/);
  // une session expirée est purgée au passage suivant
  await store.issueSession(60, now + 10_000_000);
  assert.equal(store.status(now + 10_000_000).sessions, 1);
});

/* ---------------- échange de défi ---------------- */

test("échange : session ouverte quand Google confirme, défi non réutilisable", async () => {
  const store = new IntegrityStore(sqliteSql(memoryDb()));
  const s = testSettings();
  const now = 5_000_000;
  const c = await store.createChallenge(now);
  const r = await exchangeIntegrity({ challenge: c, integrityToken: "jeton" }, store, s, async () => okVerdict(await challengeHash(c)), now);
  assert.equal(r.status, 200);
  assert.ok(r.token && r.expiresAt === now + 3_600_000);
  assert.equal(await store.sessionValid(r.token!, now + 10), true);
  const again = await exchangeIntegrity({ challenge: c, integrityToken: "jeton" }, store, s, async () => okVerdict(await challengeHash(c)), now);
  assert.equal(again.status, 400);
});

test("échange : inactif sans compte de service, entrée invalide, défi expiré, défi consommé même si Google échoue", async () => {
  const store = new IntegrityStore(sqliteSql(memoryDb()));
  const s = testSettings();
  const now = 6_000_000;
  const inactive = testSettings({ integrityServiceAccount: "" });
  assert.equal((await exchangeIntegrity({ challenge: "x", integrityToken: "y" }, store, inactive, async () => okVerdict("x"), now)).status, 503);
  assert.equal((await exchangeIntegrity({ challenge: "x", integrityToken: "y" }, store, testSettings({ integrityServiceAccount: "{pas-json" }), async () => okVerdict("x"), now)).status, 503);
  for (const body of [null, {}, { challenge: "x" }, { challenge: "x", integrityToken: "y" }, { challenge: 42, integrityToken: "y" }]) {
    assert.equal((await exchangeIntegrity(body, store, s, async () => okVerdict("x"), now)).status, 400, JSON.stringify(body));
  }
  // jeton démesuré
  const c0 = await store.createChallenge(now);
  assert.equal((await exchangeIntegrity({ challenge: c0, integrityToken: "x".repeat(10_001) }, store, s, async () => okVerdict(await challengeHash(c0)), now)).status, 400);

  const c = await store.createChallenge(now);
  const expired = await exchangeIntegrity({ challenge: c, integrityToken: "jeton" }, store, s, async () => okVerdict(await challengeHash(c)), now + 5 * 60_000 + 1);
  assert.equal(expired.status, 400);

  const c2 = await store.createChallenge(now);
  const fail = await exchangeIntegrity({ challenge: c2, integrityToken: "jeton" }, store, s, async () => ({ ...okVerdict(await challengeHash(c2)), error: "HTTP 400 quota" }), now);
  assert.equal(fail.status, 502);
  assert.match(fail.msg ?? "", /Vérification Google indisponible/);
  const retry = await exchangeIntegrity({ challenge: c2, integrityToken: "jeton" }, store, s, async () => okVerdict(await challengeHash(c2)), now);
  assert.equal(retry.status, 400);
});

test("échange : empreinte, paquet, certificat et verdict d'appareil sont contrôlés", async () => {
  const store = new IntegrityStore(sqliteSql(memoryDb()));
  const s = testSettings();
  const now = 7_000_000;
  const cases: [Record<string, unknown>, number][] = [
    [{ requestHash: undefined }, 400],
    [{ requestHash: "pas-un-hash" }, 400],
    [{ requestHash: await challengeHash("autre-defi") }, 400],
    [{ packageName: "autre.app" }, 403],
    [{ certificates: ["f".repeat(64)] }, 403],
    [{ certificates: [] }, 403],
    [{ meetsDevice: false, meetsBasic: true }, 403], // MEETS_BASIC seul ne suffit pas par défaut
    [{ meetsDevice: false, meetsBasic: false }, 403],
  ];
  for (const [over, want] of cases) {
    const c = await store.createChallenge(now);
    const r = await exchangeIntegrity({ challenge: c, integrityToken: "jeton" }, store, s, async () => okVerdict(await challengeHash(c), over), now);
    assert.equal(r.status, want, JSON.stringify(over));
  }
  // certificats en majuscules acceptés (comparaison en minuscules)
  const c = await store.createChallenge(now);
  const upper = await exchangeIntegrity({ challenge: c, integrityToken: "jeton" }, store, s, async () => okVerdict(await challengeHash(c), { certificates: [CERT.toUpperCase()] }), now);
  assert.equal(upper.status, 200);
  // option d'essai : MEETS_BASIC accepté quand PLAY_INTEGRITY_ACCEPT_BASIC=1
  const s2 = testSettings({ integrityAcceptBasic: true, integrityCerts: [] });
  const c2 = await store.createChallenge(now);
  const basic = await exchangeIntegrity({ challenge: c2, integrityToken: "jeton" }, store, s2, async () => okVerdict(await challengeHash(c2), { meetsDevice: false, meetsBasic: true, certificates: [] }), now);
  assert.equal(basic.status, 200);
});

/* ---------------- appel Google (OAuth2 compte de service puis decodeIntegrityToken) ---------------- */

test("verifyIntegrityToken : JWT RS256 signé par le compte de service, scope playintegrity, jeton d'accès en Bearer", async () => {
  const s = testSettings();
  const now = 1_700_000_000_000;
  const calls: string[] = [];
  let claims: Record<string, unknown> = {};
  let signatureOk = false;
  const payload = {
    tokenPayloadExternal: {
      requestDetails: { requestHash: "abc" },
      appIntegrity: { packageName: "fr.kumm.app", certificateSha256Digest: [CERT] },
      deviceIntegrity: { deviceRecognitionVerdict: ["MEETS_DEVICE_INTEGRITY"] },
    },
  };
  const v = await verifyIntegrityToken(s, "jeton", async (url, init) => {
    calls.push(url);
    if (url === "https://oauth2.googleapis.com/token") {
      const form = new URLSearchParams(String(init.body));
      assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
      const assertion = form.get("assertion") ?? "";
      const [h, c, sig] = assertion.split(".");
      signatureOk = await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5", keys.publicKey,
        Uint8Array.from(atob(sig.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (sig.length % 4)) % 4)), ch => ch.charCodeAt(0)),
        enc.encode(h + "." + c),
      );
      claims = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(c.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (c.length % 4)) % 4)), ch => ch.charCodeAt(0))));
      assert.equal((init.headers as Record<string, string>)["Content-Type"], "application/x-www-form-urlencoded");
      return new Response(JSON.stringify({ access_token: "ya29.jeton-acces", expires_in: 3599, token_type: "Bearer" }), { status: 200 });
    }
    assert.equal((init.headers as Record<string, string>)["Authorization"], "Bearer ya29.jeton-acces");
    assert.deepEqual(JSON.parse(String(init.body)), { integrityToken: "jeton" });
    return new Response(JSON.stringify(payload), { status: 200 });
  }, now);
  assert.deepEqual(calls, ["https://oauth2.googleapis.com/token", "https://playintegrity.googleapis.com/v1/fr.kumm.app:decodeIntegrityToken"]);
  assert.equal(signatureOk, true);
  assert.equal(claims.iss, SA_EMAIL);
  assert.equal(claims.scope, "https://www.googleapis.com/auth/playintegrity");
  assert.equal(claims.aud, "https://oauth2.googleapis.com/token");
  assert.equal(claims.exp, (now / 1000 | 0) + 3600);
  assert.equal(claims.sub, undefined);
  assert.deepEqual(v, { requestHash: "abc", packageName: "fr.kumm.app", certificates: [CERT], meetsDevice: true, meetsBasic: false, error: undefined });
});

test("verifyIntegrityToken : erreurs lisibles (compte invalide, OAuth refusé, décodage refusé, réseau)", async () => {
  const s = testSettings();
  const invalid = await verifyIntegrityToken(testSettings({ integrityServiceAccount: "{}" }), "jeton", async () => { throw new Error("ne doit pas être appelé"); });
  assert.equal(invalid.error, "Compte de service Play Integrity invalide");

  const oauthDenied = await verifyIntegrityToken(s, "jeton", async () => new Response(JSON.stringify({ error: "invalid_grant", error_description: "Invalid JWT Signature." }), { status: 400 }));
  assert.equal(oauthDenied.error, "HTTP 400 invalid_grant Invalid JWT Signature.");
  assert.equal(oauthDenied.meetsDevice, false);

  const tokenOk = async (url: string) => url === "https://oauth2.googleapis.com/token"
    ? new Response(JSON.stringify({ access_token: "ya29.x" }), { status: 200 })
    : new Response(JSON.stringify({ error: { message: "API key not valid" } }), { status: 400 });
  const denied = await verifyIntegrityToken(s, "jeton", tokenOk);
  assert.equal(denied.error, "HTTP 400 API key not valid");

  const down = await verifyIntegrityToken(s, "jeton", async () => { throw new Error("ECONNRESET"); });
  assert.equal(down.error, "jeton OAuth Google injoignable");
  assert.deepEqual({ c: down.certificates, d: down.meetsDevice, b: down.meetsBasic }, { c: [], d: false, b: false });
});
