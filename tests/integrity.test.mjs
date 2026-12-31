// Play Integrity côté serveur : défi à usage unique, vérification (injectée, ou simulée avec un vrai compte de
// service RSA), session et contrôle Bearer.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const CERT = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const SA_EMAIL = "kumm-test@kumm-test.iam.gserviceaccount.com";

// Compte de service de test : vraie paire RSA générée localement, clé privée au format PKCS#8 (comme Google).
const dir = mkdtempSync(path.join(os.tmpdir(), "kumm-integrity-"));
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const saFile = path.join(dir, "sa.json");
writeFileSync(saFile, JSON.stringify({
  type: "service_account", client_email: SA_EMAIL, private_key: privateKey.export({ type: "pkcs8", format: "pem" })
}));

// Réglages lus au chargement du module.
process.env.PLAY_INTEGRITY_SA_FILE = saFile;
process.env.PLAY_INTEGRITY_PACKAGE = "fr.kumm.app";
process.env.PLAY_INTEGRITY_CERT_SHA256 = CERT;
const { createChallenge, exchange, integrityConfigured, integrityStatus, sessionValid, verifyIntegrityToken } =
  await import("../server/integrity.ts");

test.after(() => rmSync(dir, { recursive: true, force: true }));

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("base64");

/** Verdict Google simulé, correct pour le défi donné. */
const okVerdict = (challenge, over = {}) => ({
  requestHash: sha256(challenge),
  packageName: "fr.kumm.app",
  certificates: [CERT],
  meetsDevice: true,
  meetsBasic: false,
  ...over
});

test("défi unique et session ouverte quand Google confirme", async () => {
  assert.equal(integrityConfigured(), true);
  const c1 = createChallenge(), c2 = createChallenge();
  assert.ok(c1 && c2 && c1 !== c2);
  const r = await exchange({ challenge: c1, integrityToken: "jeton" }, async () => okVerdict(c1));
  assert.equal(r.status, 200);
  assert.ok(r.token && Number.isFinite(r.expiresAt) && r.expiresAt > Date.now());
  assert.equal(sessionValid("Bearer " + r.token), true);
  assert.equal(sessionValid("Bearer " + r.token, r.expiresAt + 1), false);
  // un défi ne sert qu'une fois
  const again = await exchange({ challenge: c1, integrityToken: "jeton" }, async () => okVerdict(c1));
  assert.equal(again.status, 400);
  const st = integrityStatus();
  assert.equal(st.active, true);
  assert.ok(st.sessions >= 1);
});

test("un défi est consommé même si la vérification échoue", async () => {
  const c = createChallenge();
  const fail = await exchange({ challenge: c, integrityToken: "jeton" }, async () => ({ ...okVerdict(c), error: "HTTP 400 quota" }));
  assert.equal(fail.status, 502);
  const retry = await exchange({ challenge: c, integrityToken: "jeton" }, async () => okVerdict(c));
  assert.equal(retry.status, 400);
  // entrée invalide
  for (const body of [null, {}, { challenge: "x" }, { challenge: "x", integrityToken: "y" }]) {
    assert.equal((await exchange(body, async () => okVerdict("x"))).status, 400, JSON.stringify(body));
  }
});

test("empreinte, paquet, certificat et verdict d'appareil sont contrôlés", async () => {
  const cases = [
    [{ requestHash: sha256("autre-defi") }, 400],
    [{ requestHash: "pas-un-hash" }, 400],
    [{ packageName: "autre.app" }, 403],
    [{ certificates: ["ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"] }, 403],
    [{ meetsDevice: false, meetsBasic: true }, 403], // MEETS_BASIC seul ne suffit pas par défaut
    [{ meetsDevice: false, meetsBasic: false }, 403]
  ];
  for (const [over, want] of cases) {
    const c = createChallenge();
    const r = await exchange({ challenge: c, integrityToken: "jeton" }, async () => okVerdict(c, over));
    assert.equal(r.status, want, JSON.stringify(over));
  }
  // certificat annoncé en majuscules accepté (comparaison en minuscules)
  const c = createChallenge();
  const upper = await exchange({ challenge: c, integrityToken: "jeton" }, async () => okVerdict(c, { certificates: [CERT.toUpperCase()] }));
  assert.equal(upper.status, 200);
});

test("verifyIntegrityToken : JWT RS256 du compte de service, scope playintegrity, jeton d'accès en Bearer", async () => {
  const now = 1_700_000_000_000;
  const calls = [];
  let claims = {}, signatureOk = false;
  const payload = {
    tokenPayloadExternal: {
      requestDetails: { requestHash: "abc" },
      appIntegrity: { packageName: "fr.kumm.app", certificateSha256Digest: [CERT] },
      deviceIntegrity: { deviceRecognitionVerdict: ["MEETS_DEVICE_INTEGRITY"] }
    }
  };
  const v = await verifyIntegrityToken("jeton", async (url, init) => {
    calls.push(url);
    if (url === "https://oauth2.googleapis.com/token") {
      const form = new URLSearchParams(String(init.body));
      assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
      const [h, c, sig] = (form.get("assertion") ?? "").split(".");
      signatureOk = crypto.createVerify("RSA-SHA256").update(h + "." + c).verify(publicKey, Buffer.from(sig, "base64url"));
      claims = JSON.parse(Buffer.from(c, "base64url").toString("utf8"));
      assert.equal(init.headers["Content-Type"], "application/x-www-form-urlencoded");
      return new Response(JSON.stringify({ access_token: "ya29.jeton-acces", expires_in: 3599 }), { status: 200 });
    }
    assert.equal(init.headers["Authorization"], "Bearer ya29.jeton-acces");
    assert.deepEqual(JSON.parse(String(init.body)), { integrityToken: "jeton" });
    return new Response(JSON.stringify(payload), { status: 200 });
  }, now);
  assert.deepEqual(calls, ["https://oauth2.googleapis.com/token", "https://playintegrity.googleapis.com/v1/fr.kumm.app:decodeIntegrityToken"]);
  assert.equal(signatureOk, true);
  assert.equal(claims.iss, SA_EMAIL);
  assert.equal(claims.scope, "https://www.googleapis.com/auth/playintegrity");
  assert.equal(claims.aud, "https://oauth2.googleapis.com/token");
  assert.equal(claims.exp, Math.floor(now / 1000) + 3600);
  assert.deepEqual(v, { requestHash: "abc", packageName: "fr.kumm.app", certificates: [CERT], meetsDevice: true, meetsBasic: false, error: undefined });

  // OAuth refusé, décodage refusé, réseau coupé : erreurs lisibles
  const oauthDenied = await verifyIntegrityToken("jeton", async () => new Response(JSON.stringify({ error: "invalid_grant", error_description: "Invalid JWT Signature." }), { status: 400 }));
  assert.equal(oauthDenied.error, "HTTP 400 invalid_grant Invalid JWT Signature.");
  const tokenOk = async (url) => url === "https://oauth2.googleapis.com/token"
    ? new Response(JSON.stringify({ access_token: "ya29.x" }), { status: 200 })
    : new Response(JSON.stringify({ error: { message: "API key not valid" } }), { status: 400 });
  assert.equal((await verifyIntegrityToken("jeton", tokenOk)).error, "HTTP 400 API key not valid");
  const down = await verifyIntegrityToken("jeton", async () => { throw new Error("ECONNRESET"); });
  assert.equal(down.error, "jeton OAuth Google injoignable");
  assert.equal(down.meetsDevice, false);
});

test("sessions : en-tête Bearer exigé et jetons inconnus refusés", () => {
  assert.equal(sessionValid(null), false);
  assert.equal(sessionValid("Basic dGhpc2lzbm90YWJlYXJlcg"), false);
  assert.equal(sessionValid("Bearer trop-court"), false);
  assert.equal(sessionValid("Bearer " + "A".repeat(43)), false);
});
