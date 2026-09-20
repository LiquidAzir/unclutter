import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { ADWALL_SELECTOR, adblockWalls, collectCandidates, matchingElements } from "../lib/dom";
import {
  ANALYSIS_VERSION,
  POLICY_VERSION,
  removeManualRule,
  staleStorageKeys,
  type Rule,
} from "../lib/model";

const doc = (html: string) => new JSDOM(html).window.document;
const selectors = (html: string) => collectCandidates(doc(html)).map((c) => c.selector);

test("wrapper > slot > inner chains are asked about once; distinct children still get their own question", () => {
  // One block described three times.
  assert.deepEqual(
    selectors(
      '<main><h1>Story</h1></main><div class="ad-wrapper"><div class="ad-slot"><div class="ad-inner">Advertisement</div></div></div>',
    ),
    ["div.ad-wrapper"],
  );
  // Empty reserved-space chains too.
  assert.deepEqual(
    selectors('<main></main><div class="ad-wrapper"><div class="ad-slot"></div></div>'),
    ["div.ad-wrapper"],
  );
  // A child whose text differs from its wrapper carries new evidence.
  assert.deepEqual(
    selectors(
      '<main></main><div class="promo-rail"><div class="ad-slot">Advertisement</div><div class="related-links">More stories</div></div>',
    ),
    ["div.promo-rail", "div.ad-slot", "div.related-links"],
  );
  // The same class also used OUTSIDE the wrapper must stay, or those copies would be lost.
  assert.deepEqual(
    selectors(
      '<main></main><div class="ad-wrapper"><div class="ad-slot">Advertisement</div></div><div class="ad-slot">Advertisement</div>',
    ),
    ["div.ad-wrapper", "div.ad-slot"],
  );
  // A wrapper that is only a candidate for being an <aside> is not a clutter block:
  // Jev may keep the sidebar, so the ad inside still needs its own question.
  assert.deepEqual(
    selectors('<main></main><aside id="rail"><div class="ad-slot">Ad</div></aside>'),
    ["aside#rail", "div.ad-slot"],
  );
  // Consent containers keep both layers, as before.
  assert.deepEqual(
    selectors(
      '<main></main><div id="sp_message_container_123456"><iframe id="sp_message_iframe_123456" title="Privacy consent"></iframe></div>',
    ),
    ['div[id^="sp_message_container_"]', 'iframe[id^="sp_message_iframe_"]'],
  );
});

test("adblock walls are recognised in common non-English wordings, never from ordinary copy", () => {
  const wall = (text: string) =>
    doc(
      `<main><article><h1>Story</h1></article></main><div class="x9QzLmT" style="position:fixed"><h2>${text}</h2><button>OK</button></div>`,
    );
  for (const text of [
    "Bitte deaktivieren Sie Ihren Werbeblocker",
    "Veuillez désactiver votre bloqueur de publicité",
    "Por favor, desactiva tu bloqueador de anuncios",
    "Desative o seu bloqueador de anúncios",
    "Disattiva il blocco degli annunci",
    "Schakel je advertentieblokker uit",
    "Please turn off your ad blocker",
  ])
    assert.equal(matchingElements(wall(text), ADWALL_SELECTOR).length, 1, text);
  for (const text of ["Bitte abonnieren Sie unseren Newsletter", "Welcome back, reader"])
    assert.deepEqual(adblockWalls(wall(text)), [], text);
});

test("only picker rules can be deleted; stale storage keys are identified precisely", () => {
  const rules: Rule[] = [
    { selector: "div.ad-slot", category: "ad", enabled: true },
    { selector: "div.mine", category: "manual", enabled: true },
  ];
  assert.deepEqual(removeManualRule(rules, "div.mine"), [rules[0]]);
  assert.throws(() => removeManualRule(rules, "div.ad-slot"), /Only your own rules/);
  assert.throws(() => removeManualRule(rules, "div.missing"), /not found/);
  assert.equal(rules.length, 2);

  const live = [
    "apiKey",
    "enabled",
    "mode",
    "provider",
    `profile:https://example.com|v${POLICY_VERSION}|abc123`,
    `auto:https://example.com|v${POLICY_VERSION}|abc123:a${ANALYSIS_VERSION}`,
    `wall:https://example.com|v${POLICY_VERSION}|abc123:a${ANALYSIS_VERSION}`,
  ];
  const stale = [
    `profile:https://example.com|v${POLICY_VERSION + 1}|abc123`,
    `auto:https://example.com|v${POLICY_VERSION}|abc123:a${ANALYSIS_VERSION - 1}`,
    `wall:https://example.com|v${POLICY_VERSION}|abc123:a${ANALYSIS_VERSION + 1}`,
  ];
  assert.deepEqual(staleStorageKeys([...live, ...stale]), stale);
});
