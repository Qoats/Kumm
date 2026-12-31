import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { makeRelease } from "../scripts/android/release.mjs";

const signature = Hex => "Signer #1 certificate SHA-256 digest: " + Hex.repeat(64);
const apk = Buffer.from("apk de test");
const input = {
  apk, code: "131", previous: { code: 130 },
  badging: "package: name='fr.kumm.app' versionCode='131' versionName='0.52.2'",
  oldSignature: signature("a"), newSignature: signature("a")
};

test("publication Android compatible, croissante et signée", () => {
  assert.equal(makeRelease(input).sha256, crypto.createHash("sha256").update(apk).digest("hex"));
  assert.throws(() => makeRelease({ ...input, previous: { code: 131 } }), /doit augmenter/);
  assert.throws(() => makeRelease({ ...input, badging: input.badging.replace("131", "130") }), /ne correspond pas/);
  assert.throws(() => makeRelease({ ...input, newSignature: signature("b") }), /certificat diffère/);
  assert.throws(() => makeRelease({ ...input, oldSignature: "" }), /certificat diffère/);
  // apksigner récent : « Signer (minSdkVersion=…) » au lieu de « Signer #1 »
  const ranged = Hex => `Signer (minSdkVersion=24, maxSdkVersion=2147483647) certificate SHA-256 digest: ${Hex.repeat(64)}`;
  assert.equal(makeRelease({ ...input, newSignature: ranged("a") }).code, 131);
  assert.throws(() => makeRelease({ ...input, newSignature: ranged("b") }), /certificat diffère/);
  // migration volontaire : seulement avec l’autorisation explicite, et jamais pour un APK non signé
  assert.equal(makeRelease({ ...input, newSignature: signature("b"), allowCertificateChange: true }).code, 131);
  assert.throws(() => makeRelease({ ...input, newSignature: "", allowCertificateChange: true }), /pas signé/);
});

// François SIROUX
