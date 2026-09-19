import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { createCleaner, isAllowedSelector } from "../lib/dom";
import {
  ADWALL_SELECTOR,
  ANALYSIS_VERSION,
  MAX_RULES,
  addRule,
  mergeRules,
  profileSchema,
  shouldAutoAnalyzeWall,
  type Rule,
  type Settings,
} from "../lib/model";
import { pickTarget } from "../lib/picker";

const doc = (html: string) => new JSDOM(html).window.document;
const rule = (selector: string, category: Rule["category"] = "ad", enabled = true): Rule => ({
  selector,
  category,
  enabled,
});

test("picker climbs to the nearest stable, safely hideable ancestor and reports every match", () => {
  const d = doc(
    '<main><article><h1>Story</h1><p id="body-text">Editorial content stays.</p></article></main>' +
      '<div class="related-box"><div><span id="leaf">More stories</span></div></div>' +
      '<div class="related-box"><span>Even more</span></div>' +
      '<div><span id="anonymous">No stable hook anywhere</span></div>' +
      '<div class="signup-box"><form><input type="email"></form><b id="in-form">Join</b></div>',
  );
  const target = pickTarget(d.querySelector("#leaf")!, d);
  assert.equal(target?.selector, "span#leaf");
  const wrapper = pickTarget(d.querySelector(".related-box > div")!, d);
  assert.equal(wrapper?.selector, "div.related-box");
  assert.equal(wrapper?.elements.length, 2);
  // Nothing stable to target, protected content, and credential forms are refused.
  assert.equal(pickTarget(d.querySelector("#anonymous")!.parentElement!, d), null);
  assert.equal(pickTarget(d.querySelector("article")!, d), null);
  assert.equal(pickTarget(d.querySelector(".signup-box")!, d), null);
  // A picked rule hides and restores exactly like an AI-reviewed one.
  const cleaner = createCleaner(d);
  assert.equal(cleaner.apply([rule(wrapper!.selector, "manual")]), 2);
  assert.equal((d.querySelector("#body-text") as HTMLElement).style.display, "");
  cleaner.restore();
  assert.equal((d.querySelector(".related-box") as HTMLElement).style.display, "");
});

test("only the fixed selector shapes are ever accepted from the page", () => {
  for (const selector of ["div.related-box", "aside#promo", 'div[data-testid="ad-unit"]'])
    assert.equal(isAllowedSelector(selector), true);
  assert.equal(isAllowedSelector(ADWALL_SELECTOR), true);
  for (const selector of ["body", "main", "div", "div.a,main", "div > p", "*", "div:has(p)", ""])
    assert.equal(isAllowedSelector(selector), false);
});

test("re-analysis keeps picker rules and keep-visible choices; adding never rewrites rules", () => {
  const before = [rule("div.ad-slot", "ad", false), rule("div.mine", "manual"), rule("div.old")];
  const merged = mergeRules(before, [rule("div.ad-slot"), rule("div.fresh", "promotion")]);
  assert.deepEqual(merged, [
    rule("div.ad-slot", "ad", false),
    rule("div.fresh", "promotion"),
    rule("div.mine", "manual"),
  ]);
  // Jev re-finding a picked element does not duplicate it.
  assert.equal(mergeRules(before, [rule("div.mine")]).length, 1);
  const many = Array.from({ length: MAX_RULES }, (_, i) => rule(`div.ad-slot${i}`));
  const capped = mergeRules([rule("div.mine", "manual")], many);
  assert.equal(capped.length, MAX_RULES);
  assert.equal(capped.at(-1)!.category, "manual");
  assert.equal(profileSchema.shape.rules.safeParse(capped).success, true);

  assert.deepEqual(addRule(before, rule("div.new", "manual")).slice(0, 3), before);
  assert.deepEqual(addRule(before, rule("div.ad-slot", "manual"))[0], rule("div.ad-slot"));
  assert.throws(() => addRule(many, rule("div.extra", "manual")), /already has 60 rules/);
});

test("a late wall triggers at most one extra automatic review, only on current enabled templates", () => {
  const settings: Settings = {
    mode: "auto",
    enabled: true,
    apiKey: "synthetic-test-key",
    provider: "vercel",
  };
  const profile = profileSchema.parse({
    key: "test",
    origin: "https://example.com",
    label: "article",
    enabled: true,
    version: 1,
    analysisVersion: ANALYSIS_VERSION,
    analyzedAt: 1,
    candidateCount: 3,
    rules: [rule("div.ad-slot")],
  });
  assert.equal(shouldAutoAnalyzeWall(settings, profile, false), true);
  assert.equal(shouldAutoAnalyzeWall(settings, profile, true), false);
  assert.equal(shouldAutoAnalyzeWall({ ...settings, mode: "manual" }, profile, false), false);
  assert.equal(shouldAutoAnalyzeWall({ ...settings, apiKey: "" }, profile, false), false);
  assert.equal(shouldAutoAnalyzeWall({ ...settings, enabled: false }, profile, false), false);
  assert.equal(shouldAutoAnalyzeWall(settings, null, false), false);
  assert.equal(shouldAutoAnalyzeWall(settings, { ...profile, enabled: false }, false), false);
  assert.equal(shouldAutoAnalyzeWall(settings, { ...profile, analysisVersion: 0 }, false), false);
  const learned = { ...profile, rules: [...profile.rules, rule(ADWALL_SELECTOR, "adwall")] };
  assert.equal(shouldAutoAnalyzeWall(settings, learned, false), false);
});
