import { browser } from "wxt/browser";
import { z } from "zod";
import { isAllowedSelector } from "../lib/dom";
import { evaluate } from "../lib/jev";
import { providers, providerKeyLabel, resolveProvider } from "../lib/providers";
import {
  addRule,
  ADWALL_SELECTOR,
  contextSchema,
  locationSchema,
  mergeRules,
  removeManualRule,
  staleStorageKeys,
  POLICY_VERSION,
  ANALYSIS_VERSION,
  shouldAutoAnalyze,
  shouldAutoAnalyzeWall,
  profileSchema,
  snapshotSchema,
  unwrap,
  type PageContext,
  type PageLocation,
  type PageState,
  type Profile,
  type Reply,
  type Settings,
  type Snapshot,
} from "../lib/model";

const uiMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("settings") }),
  z.object({
    type: z.literal("saveKey"),
    key: z.string().trim().min(1).max(1000),
    provider: z.enum(providers),
  }),
  z.object({ type: z.literal("provider"), provider: z.enum(providers) }),
  z.object({ type: z.literal("removeKey") }),
  z.object({ type: z.literal("global"), enabled: z.boolean() }),
  z.object({ type: z.literal("mode"), mode: z.enum(["manual", "auto"]) }),
  z.object({ type: z.literal("status"), tabId: z.number().int() }),
  z.object({ type: z.literal("analyze"), tabId: z.number().int() }),
  z.object({ type: z.literal("toggle"), tabId: z.number().int(), enabled: z.boolean() }),
  z.object({
    type: z.literal("rule"),
    tabId: z.number().int(),
    selector: z.string().max(400),
    enabled: z.boolean(),
  }),
  z.object({ type: z.literal("forget"), tabId: z.number().int() }),
  z.object({ type: z.literal("pick"), tabId: z.number().int() }),
  z.object({
    type: z.literal("deleteRule"),
    tabId: z.number().int(),
    selector: z.string().max(400),
  }),
]);
const pageMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("sync"),
    context: contextSchema,
    hiddenCount: z.number().int().min(0).max(1200),
  }),
  z.object({
    type: z.literal("visit"),
    context: contextSchema,
    reason: z.literal("wall").optional(),
  }),
  z.object({
    type: z.literal("picked"),
    context: contextSchema,
    selector: z.string().min(1).max(400).refine(isAllowedSelector),
  }),
  z.object({
    type: z.literal("unpick"),
    context: contextSchema,
    selector: z.string().min(1).max(400),
  }),
  z.object({ type: z.literal("pickEnd"), context: contextSchema }),
]);
const PICK_SESSION_MS = 5 * 60_000;
const profileKey = (key: string) => `profile:${key}`;
const attemptKeyFor = (key: string) => `auto:${key}:a${ANALYSIS_VERSION}`;
const wallAttemptKeyFor = (key: string) => `wall:${key}:a${ANALYSIS_VERSION}`;

export default defineBackground(() => {
  const action = browser.action ?? browser.browserAction;
  const jobs = new Map<string, Promise<void>>();
  const tabJobs = new Set<number>();
  const tabErrors = new Map<number, string>();
  // Picker rules are only accepted from a tab the popup armed moments ago.
  const picking = new Map<number, number>();
  // Chrome restricts storage to trusted extension contexts. Firefox lacks this
  // API; content code still never reads storage or receives credentials.
  void browser.storage.local
    .setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" })
    .catch(() => undefined);
  const settings = async (): Promise<Settings> => {
    const data = await browser.storage.local.get(["enabled", "apiKey", "mode", "provider"]);
    return {
      enabled: data.enabled !== false,
      apiKey: typeof data.apiKey === "string" ? data.apiKey : "",
      provider: resolveProvider(data.provider),
      mode: data.mode === "auto" ? "auto" : "manual",
    };
  };
  const profile = async (context: PageContext): Promise<Profile | null> => {
    const key = profileKey(context.key);
    const parsed = profileSchema.safeParse((await browser.storage.local.get(key))[key]);
    return parsed.success &&
      parsed.data.version === POLICY_VERSION &&
      parsed.data.origin === context.origin
      ? parsed.data
      : null;
  };
  const badge = async (tabId: number, state?: PageState, error = false) => {
    const busy = tabJobs.has(tabId);
    const paused = state && (!state.enabled || state.profile?.enabled === false);
    const saved = !!state?.profile;
    const text = error ? "!" : busy ? "…" : paused ? "OFF" : saved ? "ON" : "";
    const color = error ? "#c2413a" : busy ? "#ad6a11" : paused ? "#71717a" : "#187b61";
    const title = error
      ? "Unclutter: analysis failed — open popup"
      : busy
        ? "Unclutter: analyzing"
        : paused
          ? "Unclutter: paused"
          : saved
            ? `Unclutter: saved template · ${state.hiddenCount} hidden`
            : "Unclutter: not analyzed";
    await Promise.all([
      action.setBadgeText({ tabId, text }),
      action.setBadgeBackgroundColor({ tabId, color }),
      action.setTitle({ tabId, title }),
    ]);
  };
  // Tabs opened before install/reload have no content script (or an orphaned
  // one). Attach it on demand instead of asking the user to refresh.
  const inject = async (tabId: number) => {
    await browser.scripting.executeScript({
      target: { tabId },
      files: ["/content-scripts/cleaner.js"],
    });
  };
  // A picker-only profile (never AI-analyzed) with no rules left is just noise.
  const saveOrDrop = async (next: Profile) => {
    if (!next.rules.length && !next.analysisVersion)
      await browser.storage.local.remove(profileKey(next.key));
    else await browser.storage.local.set({ [profileKey(next.key)]: next });
  };
  const send = async <T>(tabId: number, type: string): Promise<T> => {
    const ask = async () =>
      (await browser.tabs.sendMessage(tabId, { type }, { frameId: 0 })) as Reply<T>;
    let reply: Reply<T>;
    try {
      reply = await ask();
    } catch {
      try {
        await inject(tabId);
        reply = await ask();
      } catch {
        throw new Error(
          "Unclutter can't run on this page. Browser pages, extension stores, PDFs and file URLs are not supported.",
        );
      }
    }
    return unwrap(reply);
  };
  const refresh = async (tabId: number) => send<PageState>(tabId, "refresh");
  const broadcast = async () => {
    const tabs = await browser.tabs.query({});
    await Promise.all(
      tabs
        .filter((tab) => tab.id !== undefined)
        .map((tab) => refresh(tab.id!).catch(() => undefined)),
    );
  };
  const analyze = async (tabId: number, mode: "manual" | "auto" | "wall" = "manual") => {
    const automatic = mode !== "manual";
    const full = snapshotSchema.parse(await send<Snapshot>(tabId, "snapshot"));
    // A late wall is reviewed alone and appended; existing rules are untouched.
    const snapshot: Snapshot =
      mode === "wall"
        ? { ...full, candidates: full.candidates.filter((c) => c.selector === ADWALL_SELECTOR) }
        : full;
    if (mode === "wall" && !snapshot.candidates.length) return;
    const existing = jobs.get(snapshot.context.key);
    if (existing) {
      await existing;
      await refresh(tabId);
      return;
    }
    const attemptKey = (mode === "wall" ? wallAttemptKeyFor : attemptKeyFor)(snapshot.context.key);
    let started = false;
    const task = (async () => {
      const config = await settings();
      const before = await profile(snapshot.context);
      const attempt = (await browser.storage.local.get(attemptKey))[attemptKey];
      if (
        automatic &&
        !(mode === "wall" ? shouldAutoAnalyzeWall : shouldAutoAnalyze)(config, before, !!attempt)
      )
        return;
      if (!config.apiKey)
        throw new Error(`Add your ${providerKeyLabel(config.provider)} API key first.`);
      if (!config.enabled) throw new Error("Enable Unclutter before analyzing.");
      started = true;
      tabJobs.add(tabId);
      tabErrors.delete(tabId);
      // Persist BEFORE making a paid request: a failed call or worker restart
      // must not create a retry loop across navigation or another tab.
      await browser.storage.local.set({ [attemptKey]: { startedAt: Date.now(), error: null } });
      await badge(tabId);
      const rules = await evaluate(snapshot, config.apiKey, config.provider);
      const latestConfig = await settings();
      if (!latestConfig.enabled || (automatic && latestConfig.mode !== "auto")) return;
      const current = locationSchema.parse(await send<PageLocation>(tabId, "location"));
      if (current.url !== snapshot.url || current.context.key !== snapshot.context.key)
        throw new Error("Page changed during analysis. Result discarded.");
      const latest = await profile(snapshot.context);
      if (JSON.stringify(latest) !== JSON.stringify(before))
        throw new Error("Rules changed during analysis. Your edits were kept; retry if needed.");
      if (mode === "wall") {
        // The kept attempt record stops repeat reviews when Jev declines.
        if (!before || !rules.length) return;
        const next: Profile = { ...before, rules: rules.reduce(addRule, before.rules) };
        await browser.storage.local.set({ [profileKey(next.key)]: next });
        return;
      }
      const next: Profile = {
        ...snapshot.context,
        enabled: before?.enabled ?? true,
        version: POLICY_VERSION,
        analysisVersion: ANALYSIS_VERSION,
        analyzedAt: Date.now(),
        candidateCount: snapshot.candidates.length,
        // Keep-visible choices and picker rules survive re-analysis.
        rules: mergeRules(before?.rules ?? [], rules),
      };
      await browser.storage.local.set({ [profileKey(next.key)]: next });
      await browser.storage.local.remove(attemptKey);
    })();
    jobs.set(snapshot.context.key, task);
    try {
      await task;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Analysis failed.";
      tabErrors.set(tabId, message);
      // Only a request that actually started counts as an attempt.
      if (started)
        await browser.storage.local.set({
          [attemptKey]: { startedAt: Date.now(), error: message },
        });
      throw error;
    } finally {
      jobs.delete(snapshot.context.key);
      tabJobs.delete(tabId);
      // A skipped automatic visit changed nothing; do not wake every tab for it.
      if (started) await broadcast();
      if (tabErrors.has(tabId)) await badge(tabId, undefined, true).catch(() => undefined);
    }
  };

  browser.runtime.onInstalled.addListener(() => {
    void (async () => {
      const stale = staleStorageKeys(Object.keys(await browser.storage.local.get(null)));
      if (stale.length) await browser.storage.local.remove(stale);
    })().catch(() => undefined);
    void (async () => {
      const tabs = await browser.tabs.query({ url: ["http://*/*", "https://*/*"] });
      await Promise.all(
        tabs
          .filter((tab) => tab.id !== undefined && !tab.discarded)
          .map((tab) => inject(tab.id!).catch(() => undefined)),
      );
    })().catch(() => undefined);
  });
  browser.tabs.onRemoved.addListener((tabId) => {
    picking.delete(tabId);
    tabJobs.delete(tabId);
    tabErrors.delete(tabId);
  });
  browser.tabs.onUpdated.addListener((tabId, change) => {
    if (change.status === "loading") {
      picking.delete(tabId);
      tabErrors.delete(tabId);
      void badge(tabId).catch(() => undefined);
    }
  });

  browser.runtime.onMessage.addListener((raw: unknown, sender, sendResponse) => {
    const handle = async (): Promise<unknown> => {
      if (sender.id !== browser.runtime.id) throw new Error("Untrusted sender.");
      if (sender.tab) {
        const message = pageMessage.parse(raw);
        if (
          sender.frameId !== 0 ||
          sender.tab.id === undefined ||
          !sender.url ||
          new URL(sender.url).origin !== message.context.origin ||
          !message.context.key.startsWith(`${message.context.origin}|v${POLICY_VERSION}|`)
        )
          throw new Error("Invalid page context.");
        if (message.type === "visit") {
          await analyze(sender.tab.id, message.reason === "wall" ? "wall" : "auto");
          return null;
        }
        if (message.type === "pickEnd") {
          picking.delete(sender.tab.id);
          return null;
        }
        if (message.type === "picked" || message.type === "unpick") {
          const armed = picking.get(sender.tab.id);
          if (!armed || Date.now() - armed > PICK_SESSION_MS)
            throw new Error("Picker session expired. Start it again from the popup.");
          if (jobs.has(message.context.key))
            throw new Error("Analysis in progress. Try again in a moment.");
          const before = await profile(message.context);
          if (message.type === "unpick") {
            if (!before) throw new Error("Rule not found.");
            await saveOrDrop({
              ...before,
              rules: removeManualRule(before.rules, message.selector),
            });
            await broadcast();
            return null;
          }
          if (before && !before.enabled) throw new Error("Resume this page type first.");
          const rule = { selector: message.selector, category: "manual" as const, enabled: true };
          // analysisVersion 0 = never AI-analyzed: Analyze (manual or automatic)
          // still runs later and keeps these rules.
          const next: Profile = before
            ? { ...before, rules: addRule(before.rules, rule) }
            : {
                ...message.context,
                enabled: true,
                version: POLICY_VERSION,
                analysisVersion: 0,
                analyzedAt: Date.now(),
                candidateCount: 0,
                rules: [rule],
              };
          await browser.storage.local.set({ [profileKey(next.key)]: next });
          picking.set(sender.tab.id, Date.now());
          await broadcast();
          return null;
        }
        const config = await settings();
        const saved = await profile(message.context);
        const state: PageState = {
          context: message.context,
          profile: saved,
          enabled: config.enabled,
          hiddenCount: message.hiddenCount,
        };
        await badge(sender.tab.id, state, tabErrors.has(sender.tab.id));
        return {
          profile: saved,
          enabled: config.enabled,
          autoEnabled: config.mode === "auto" && !!config.apiKey,
        };
      }
      if (sender.url !== browser.runtime.getURL("/popup.html"))
        throw new Error("Popup access required.");
      const message = uiMessage.parse(raw);
      if (message.type === "settings") {
        const config = await settings();
        return {
          enabled: config.enabled,
          hasKey: !!config.apiKey,
          provider: config.provider,
          mode: config.mode,
        };
      }
      if (message.type === "saveKey") {
        await browser.storage.local.set({ apiKey: message.key, provider: message.provider });
        return null;
      }
      if (message.type === "provider") {
        await browser.storage.local.set({ provider: message.provider });
        return null;
      }
      if (message.type === "removeKey") {
        await browser.storage.local.remove("apiKey");
        return null;
      }
      if (message.type === "global") {
        await browser.storage.local.set({ enabled: message.enabled });
        await broadcast();
        return null;
      }
      if (message.type === "mode") {
        await browser.storage.local.set({ mode: message.mode });
        await broadcast();
        return null;
      }
      if (message.type === "status") {
        const state = await send<PageState>(message.tabId, "state");
        const attemptKey = attemptKeyFor(state.context.key);
        const attempt = (await browser.storage.local.get(attemptKey))[attemptKey] as
          | { error?: string | null }
          | undefined;
        return {
          ...state,
          busy: tabJobs.has(message.tabId) || jobs.has(state.context.key),
          error: tabErrors.get(message.tabId) ?? attempt?.error ?? null,
        };
      }
      if (message.type === "analyze") {
        await analyze(message.tabId);
        return null;
      }
      if (message.type === "pick") {
        if (!(await settings()).enabled) throw new Error("Enable Unclutter first.");
        await send<null>(message.tabId, "pick");
        picking.set(message.tabId, Date.now());
        return null;
      }
      const { context } = locationSchema.parse(await send<PageLocation>(message.tabId, "location"));
      const saved = await profile(context);
      if (!saved) throw new Error("Analyze this page type first.");
      // Forgetting also clears the recorded attempt so a fresh analysis (manual
      // or automatic) is possible and old failures stop showing.
      if (message.type === "forget")
        await browser.storage.local.remove([
          profileKey(saved.key),
          attemptKeyFor(saved.key),
          wallAttemptKeyFor(saved.key),
        ]);
      else if (message.type === "deleteRule")
        await saveOrDrop({ ...saved, rules: removeManualRule(saved.rules, message.selector) });
      else {
        if (message.type === "toggle") saved.enabled = message.enabled;
        if (message.type === "rule") {
          const rule = saved.rules.find((r) => r.selector === message.selector);
          if (!rule) throw new Error("Rule not found.");
          rule.enabled = message.enabled;
        }
        await browser.storage.local.set({ [profileKey(saved.key)]: saved });
      }
      tabErrors.delete(message.tabId);
      await broadcast();
      return null;
    };
    void handle().then(
      (data) => sendResponse({ ok: true, data }),
      (error) =>
        sendResponse({
          ok: false,
          error:
            error instanceof z.ZodError
              ? "Invalid data received. Nothing changed."
              : error instanceof Error
                ? error.message
                : "Unexpected extension error.",
        }),
    );
    return true;
  });
});
