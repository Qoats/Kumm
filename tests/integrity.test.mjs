// Play Integrity côté serveur : défi à usage unique, vérification (injectée), session et contrôle Bearer.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";

// Réglages lus au chargement du module : clé présente, certificat de signature attendu.
process.env.PLAY_INTEGRITY_KEY = "cle-de-test";
process.env.PLAY_INTEGRITY_PACKAGE = "fr.kumm.app";
process.env.PLAY_INTEGRITY_CERT_SHA256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const { createChallenge, exchange, sessionValid } = await import("../server/integrity.ts");

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("base64");

/** Verdict Google simulé, correct pour le défi donné. */
const okVerdict = (challenge, over = {}) => ({
  requestHash: sha256(challenge),
  packageName: "fr.kumm.app",
  certificates: ["0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"],
  meetsDevice: true,
  meetsBasic: false,
  ...over
});

test("défi unique et session ouverte quand Google confirme", async () => {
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
});

test("un défi est consommé même si la vérification échoue", async () => {
  const c = createChallenge();
  const fail = await exchange({ challenge: c, integrityToken: "jeton" }, async () => ({ ...okVerdict(c), error: "HTTP 400 quota" }));
  assert.equal(fail.status, 502);
  const retry = await exchange({ challenge: c, integrityToken: "jeton" }, async () => okVerdict(c));
  assert.equal(retry.status, 400);
});

test("empreinte, paquet, certificat et verdict d'appareil sont contrôlés", async () => {
  const cases = [
    [{ requestHash: sha256("autre-deffi") }, 400],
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
});

test("sessions : en-tête Bearer exigé et jetons inconnus refusés", () => {
  assert.equal(sessionValid(null), false);
  assert.equal(sessionValid("Basic dGhpc2lzbm90YWJlYXJlcg"), false);
  assert.equal(sessionValid("Bearer trop-court"), false);
  assert.equal(sessionValid("Bearer " + "A".repeat(43)), false);
});
