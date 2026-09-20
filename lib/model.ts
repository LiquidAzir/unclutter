import { z } from "zod";
import type { Provider } from "./providers";

export const POLICY_VERSION = 1;
export const ANALYSIS_VERSION = 3;
export const categories = [
  "keep",
  "ad",
  "promotion",
  "newsletter",
  "social",
  "cookie",
  "adwall",
  "uncertain",
] as const;
export type Category = (typeof categories)[number];
// Anti-adblock walls (Admiral, Funding Choices, ...) ship per-load randomized
// class names, so no stored CSS selector survives a reload. A saved rule keeps
// this token instead and the wall is re-detected structurally on every apply.
export const ADWALL_SELECTOR = "@adblock-wall";
export const MAX_RULES = 60;
// "manual" rules come from the element picker, never from Jev.
export const ruleSchema = z.object({
  selector: z.string().min(1).max(400),
  category: z.enum([...categories, "manual"]),
  enabled: z.boolean(),
});
export type Rule = z.infer<typeof ruleSchema>;
export const profileSchema = z.object({
  key: z.string(),
  label: z.string(),
  origin: z.string(),
  enabled: z.boolean(),
  version: z.number(),
  analysisVersion: z.number().default(1),
  analyzedAt: z.number(),
  candidateCount: z.number(),
  rules: z.array(ruleSchema).max(MAX_RULES),
});
export type Profile = z.infer<typeof profileSchema>;
export const contextSchema = z.object({
  key: z.string().max(200),
  label: z.string().max(200),
  origin: z.string().max(300),
  kind: z.enum(["home", "article", "product", "search", "listing", "page"]),
});
export type PageContext = z.infer<typeof contextSchema>;
export const candidateSchema = z.object({
  id: z.string().regex(/^e\d+$/),
  selector: z.string().min(1).max(400),
  tag: z.string().max(30),
  signals: z.string().max(300),
  text: z.string().max(450),
  position: z.string().max(30),
  count: z.number().int().min(1).max(20),
});
export type Candidate = z.infer<typeof candidateSchema>;
export const snapshotSchema = z.object({
  context: contextSchema,
  candidates: z.array(candidateSchema).max(60),
  url: z.string().max(4000),
});
export type Snapshot = z.infer<typeof snapshotSchema>;
export const locationSchema = snapshotSchema.omit({ candidates: true });
export type PageLocation = z.infer<typeof locationSchema>;
export type PageState = {
  context: PageContext;
  profile: Profile | null;
  enabled: boolean;
  hiddenCount: number;
};
export type Settings = {
  enabled: boolean;
  apiKey: string;
  provider: Provider;
  mode: "manual" | "auto";
};
export function shouldAutoAnalyze(
  settings: Settings,
  profile: Profile | null,
  attempted: boolean,
): boolean {
  return (
    settings.enabled &&
    settings.mode === "auto" &&
    !!settings.apiKey &&
    !attempted &&
    (!profile || (profile.enabled && profile.analysisVersion < ANALYSIS_VERSION))
  );
}
// A wall that mounts after the template was analyzed gets one extra, single
// question review. Its own persisted attempt prevents repeat paid calls.
export function shouldAutoAnalyzeWall(
  settings: Settings,
  profile: Profile | null,
  attempted: boolean,
): boolean {
  return (
    settings.enabled &&
    settings.mode === "auto" &&
    !!settings.apiKey &&
    !attempted &&
    !!profile?.enabled &&
    profile.analysisVersion >= ANALYSIS_VERSION &&
    !profile.rules.some((rule) => rule.selector === ADWALL_SELECTOR)
  );
}
// Re-analysis replaces Jev's rules but keeps the user's own decisions: rules
// they switched off stay off, and picker rules survive.
export function mergeRules(before: Rule[], fresh: Rule[]): Rule[] {
  const manual = before.filter(
    (old) => old.category === "manual" && !fresh.some((rule) => rule.selector === old.selector),
  );
  return [
    ...fresh.slice(0, MAX_RULES - manual.length).map((rule) => ({
      ...rule,
      enabled: !before.some((old) => old.selector === rule.selector && !old.enabled),
    })),
    ...manual,
  ];
}
// Adding never rewrites or reorders existing rules; re-adding re-enables.
export function addRule(before: Rule[], rule: Rule): Rule[] {
  if (before.some((old) => old.selector === rule.selector))
    return before.map((old) => (old.selector === rule.selector ? { ...old, enabled: true } : old));
  if (before.length >= MAX_RULES)
    throw new Error(`This page type already has ${MAX_RULES} rules. Remove some first.`);
  return [...before, rule];
}
// Only the user's own picker rules can be deleted; Jev's rules are switched off
// instead so a re-analysis remembers the keep-visible choice.
export function removeManualRule(before: Rule[], selector: string): Rule[] {
  const rule = before.find((old) => old.selector === selector);
  if (!rule) throw new Error("Rule not found.");
  if (rule.category !== "manual") throw new Error("Only your own rules can be removed.");
  return before.filter((old) => old !== rule);
}
// Attempt records from older analysis versions and profiles from older policy
// versions can never be read again; they only consume storage.
export function staleStorageKeys(keys: string[]): string[] {
  return keys.filter((key) => {
    const attempt = /^(?:auto|wall):.*:a(\d+)$/.exec(key);
    if (attempt) return Number(attempt[1]) !== ANALYSIS_VERSION;
    const profile = /^profile:.*\|v(\d+)\|[^|]*$/.exec(key);
    return !!profile && Number(profile[1]) !== POLICY_VERSION;
  });
}
export type Reply<T> = { ok: true; data: T } | { ok: false; error: string };
export function unwrap<T>(reply: Reply<T>): T {
  if (!reply.ok) throw new Error(reply.error);
  return reply.data;
}

export function hash(value: string): string {
  let result = 2166136261;
  for (let i = 0; i < value.length; i++) result = Math.imul(result ^ value.charCodeAt(i), 16777619);
  return (result >>> 0).toString(36);
}
