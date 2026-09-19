import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
  ADWALL_SELECTOR,
  adblockWalls,
  collectCandidates,
  createCleaner,
  matchingElements,
} from "../lib/dom";
import { evaluationRequest, rulesFromAnswers } from "../lib/jev";

const doc = (html: string) => new JSDOM(html).window.document;
// Admiral-style: randomized classes, inline fixed positioning, no stable hooks.
const wall = (cls = "fEy1ZqXT", extra = "") =>
  `<div class="${cls}" style="position:fixed;z-index:2147483647"><div class="${cls}a"><h2>Support trusted, global news.</h2><p>Please consider supporting us by disabling your adblocker or subscribing.</p><button>Allow Ads</button><button>Subscribe</button><a href="/signin">Sign In</a>${extra}</div></div>`;
const page = (body: string) =>
  doc(
    `<body style="overflow-y:hidden"><main><article><h1>Story</h1><p>Editorial content stays.</p></article></main>${body}</body>`,
  );
const rule = { selector: ADWALL_SELECTOR, category: "adwall" as const, enabled: true };

test("adblock walls become one reusable token candidate despite randomized classes", () => {
  const d = page(wall());
  const candidates = collectCandidates(d);
  assert.deepEqual(
    candidates.map((c) => c.selector),
    [ADWALL_SELECTOR],
  );
  assert.match(candidates[0]!.signals, /adblock wall/i);
  assert.equal(candidates[0]!.count, 1);
  // A later page load ships different class names; the saved token still matches.
  const next = page(wall("Qm82LxPd"));
  assert.equal(matchingElements(next, ADWALL_SELECTOR).length, 1);
  assert.equal(matchingElements(next, "@anything-else").length, 0);
});

test("hiding a wall is reversible, releases the scroll lock and never clicks its buttons", () => {
  const d = page("");
  const cleaner = createCleaner(d);
  assert.equal(cleaner.apply([rule]), 0);
  // Walls mount late, after adblock detection.
  d.body.insertAdjacentHTML("beforeend", wall());
  let clicked = false;
  for (const button of d.querySelectorAll("button"))
    button.addEventListener("click", () => {
      clicked = true;
    });
  assert.equal(cleaner.apply([rule]), 1);
  const root = d.querySelector(".fEy1ZqXT") as HTMLElement;
  assert.equal(root.style.display, "none");
  assert.equal(d.body.style.overflowY, "auto");
  assert.equal(d.querySelector("main")!.hasAttribute("style"), false);
  assert.equal(clicked, false);
  cleaner.restore();
  assert.equal(root.style.display, "");
  assert.equal(root.style.position, "fixed");
  assert.equal(d.body.style.overflowY, "hidden");
});

test("paywalls, login gates, in-flow copy and article text are never treated as walls", () => {
  // Credential input inside the wall.
  assert.equal(
    matchingElements(page(wall("a1b2c3x", '<input type="email">')), ADWALL_SELECTOR).length,
    0,
  );
  // Hybrid subscription gate.
  assert.equal(
    matchingElements(
      page(wall("a1b2c3x", "<p>Subscribe to continue reading.</p>")),
      ADWALL_SELECTOR,
    ).length,
    0,
  );
  // Plain paywall overlay without adblock language.
  assert.deepEqual(
    adblockWalls(
      page('<div style="position:fixed"><h2>Subscribe</h2><p>Sign in to continue</p></div>'),
    ),
    [],
  );
  // Editorial text about ad blockers, in normal page flow.
  assert.deepEqual(
    adblockWalls(page("<div><p>Our review of the best adblocker extensions.</p></div>")),
    [],
  );
  // Script strings do not count.
  assert.deepEqual(
    adblockWalls(page('<div style="position:fixed"><script>var adblock = 1;</script></div>')),
    [],
  );
  // A fixed app shell wrapping the whole page is too large to be a wall.
  const shell = page("");
  shell.body.innerHTML = `<div id="app" style="position:fixed"><main><p>${"Long story. ".repeat(400)}</p></main>${wall()}</div>`;
  assert.deepEqual(
    adblockWalls(shell).map((el) => el.className),
    ["fEy1ZqXT"],
  );
});

test("Jev sees an adwall choice and only a confident answer creates the token rule", () => {
  const d = page(wall());
  const candidates = collectCandidates(d);
  const request = evaluationRequest({
    context: { key: "k", label: "article", origin: "https://example.com", kind: "article" },
    url: "https://example.com/story",
    candidates,
  });
  assert.ok("adwall" in request.questions.e0!.criteria);
  const answer = (confidence: number) => ({
    answers: { e0: { type: "choice", choice: "adwall", confidence } },
  });
  assert.deepEqual(rulesFromAnswers(answer(0.97), candidates), [rule]);
  assert.deepEqual(rulesFromAnswers(answer(0.6), candidates), []);
});
