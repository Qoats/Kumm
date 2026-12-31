import { test } from "node:test";
import assert from "node:assert/strict";
import { htmlToText, parseGeneralMessages } from "../src/messages";
import { MESSAGES } from "./helpers";

const NOW = Date.parse("2026-12-31T12:00:00+01:00");

test("htmlToText : paragraphes, puces, entités, jamais de balise", () => {
  assert.equal(htmlToText("<p>La ligne H circule.</p><ul><li>Bus 15</li><li>Bus 2</li></ul>"), "La ligne H circule.\n\n• Bus 15\n\n• Bus 2");
  assert.equal(htmlToText("a<br/>b<br>c"), "a\nb\nc");
  assert.equal(htmlToText("16 &agrave; 24 &nbsp;minutes &amp; all&eacute;g&eacute;"), "16 à 24 minutes & allégé");
  assert.equal(htmlToText("&#x41;&#66;&#x3C;script&#x3E; &lt;b&gt;"), "ABscript b");
  // les chevrons restants sont retirés (aucun HTML ne peut passer)
  assert.equal(/[<>]/.test(htmlToText("<script>alert(1)</script> <img onerror=x>")), false);
  assert.equal(htmlToText("  texte   espaces  \n\n\n\nsuite  "), "texte espaces\n\nsuite");
});

test("parseGeneralMessages : messages en vigueur, incidents d'abord, doublons écartés", () => {
  const items = parseGeneralMessages(MESSAGES, NOW);
  assert.deepEqual(items.map(m => m.id), ["m-disruption", "m-dup"]);
  const [disruption, works] = items;
  assert.equal(disruption.channel, "disruption");
  assert.deepEqual(disruption.lines, ["H", "15"]);
  assert.equal(disruption.title, "Mouvement social");
  assert.equal(disruption.period, "Le 31/12/2026");
  assert.equal(disruption.text, "La ligne H circule toutes les 16 à 24 minutes.\n\n• Bus 15 : service allégé");
  assert.equal(disruption.start, new Date(Date.parse("2026-12-31T05:00:00+01:00")).toISOString());
  assert.equal(disruption.updated, new Date(Date.parse("2026-12-31T08:00:00+01:00")).toISOString());
  assert.equal(works.channel, "works");
  assert.deepEqual(works.lines, ["B"]);
  assert.equal(works.title, "Travaux B");
  assert.equal(works.period, "");
  assert.equal(works.text, "Détail B");
  assert.equal(works.start, undefined);
  assert.equal(works.updated, undefined);
});

test("parseGeneralMessages : messages futurs ou terminés filtrés par la date", () => {
  // le 4 janvier 2027 : les travaux du 5 janvier ne sont pas encore en vigueur
  const before = parseGeneralMessages(MESSAGES, Date.parse("2027-01-04T12:00:00+01:00"));
  assert.deepEqual(before.map(m => m.id), ["m-dup"]);
  // le 5 janvier : les travaux le sont
  const during = parseGeneralMessages(MESSAGES, Date.parse("2027-01-05T12:00:00+01:00"));
  assert.ok(during.some(m => m.id === "m-works"));
  // le lendemain de la fin : plus
  const after = parseGeneralMessages(MESSAGES, Date.parse("2027-01-11T12:00:00+01:00"));
  assert.equal(after.some(m => m.id === "m-works"), false);
  // forme inattendue : liste vide, pas d'exception
  assert.deepEqual(parseGeneralMessages("{}", NOW), []);
  assert.deepEqual(parseGeneralMessages('{"ServiceDelivery":{"GeneralMessageDelivery":[{"InfoMessage":[{"Content":{}}]}]}}', NOW), []);
});
