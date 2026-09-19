import { browser } from "wxt/browser";
import { collectCandidates, createCleaner } from "../lib/dom";
import { pageContext } from "../lib/page-context";
import { ANALYSIS_VERSION, unwrap, type PageState, type Profile, type Reply } from "../lib/model";

export default defineContentScript({
  matches: ["http://*/*", "https://*/*"],
  runAt: "document_idle",
  main(ctx) {
    const cleaner = createCleaner(document);
    let state: PageState = {
      context: pageContext(document, location.href),
      profile: null,
      enabled: true,
      hiddenCount: 0,
    };
    let revision = 0;
    let synced = false;
    let pendingSince = 0;
    let timeout: number | undefined;
    let lastUrl = location.href;
    let autoTimer: number | undefined;
    let autoPendingKey: string | null = null;
    const autoRequested = new Set<string>();
    let autoEnabled = false;
    const requestAuto = () => {
      if (
        !autoEnabled ||
        !state.enabled ||
        document.visibilityState !== "visible" ||
        state.profile?.enabled === false ||
        (state.profile && state.profile.analysisVersion >= ANALYSIS_VERSION)
      )
        return;
      const key = state.context.key;
      if (autoRequested.has(key) || autoPendingKey === key) return;
      clearTimeout(autoTimer);
      autoPendingKey = key;
      // Let client-rendered banners/ads mount; DOM mutation never schedules
      // additional paid calls. The background also persists attempt deduplication.
      autoTimer = ctx.setTimeout(() => {
        autoPendingKey = null;
        if (
          ctx.isInvalid ||
          !autoEnabled ||
          !state.enabled ||
          document.visibilityState !== "visible" ||
          pageContext(document, location.href).key !== key
        )
          return;
        autoRequested.add(key);
        void browser.runtime
          .sendMessage({ type: "visit", context: state.context })
          .catch(() => undefined);
      }, 1500);
    };
    const activeRules = () => (state.enabled && state.profile?.enabled ? state.profile.rules : []);
    const sync = async () => {
      const version = ++revision;
      synced = false;
      const context = pageContext(document, location.href);
      if (context.key !== state.context.key || lastUrl !== location.href) {
        cleaner.restore();
        state.hiddenCount = 0;
      }
      lastUrl = location.href;
      const result = unwrap(
        (await browser.runtime.sendMessage({
          type: "sync",
          context,
          hiddenCount: state.hiddenCount,
        })) as Reply<{ profile: Profile | null; enabled: boolean; autoEnabled: boolean }>,
      );
      if (version !== revision || ctx.isInvalid) return state;
      autoEnabled = result.autoEnabled;
      state = { context, ...result, hiddenCount: 0 };
      state.hiddenCount = cleaner.apply(activeRules());
      synced = true;
      // Update badge with actual match count, not count of stored selectors.
      await browser.runtime.sendMessage({ type: "sync", context, hiddenCount: state.hiddenCount });
      requestAuto();
      return state;
    };
    const safelySync = () =>
      void sync().catch(() => {
        cleaner.restore();
      });
    // DOM churn re-applies the cached rules locally. The background is only
    // involved when the template changed or the badge count moved; profile edits
    // arrive through its "refresh" broadcast.
    const reapply = () => {
      const context = pageContext(document, location.href);
      if (!synced || context.key !== state.context.key || lastUrl !== location.href)
        return safelySync();
      const count = cleaner.apply(activeRules());
      if (count === state.hiddenCount) return;
      state.hiddenCount = count;
      void browser.runtime
        .sendMessage({ type: "sync", context, hiddenCount: count })
        .catch(() => undefined);
    };
    // Debounced, but never starved: pages that mutate continuously (tickers,
    // carousels, ad refreshes) still get late banners hidden within a second.
    const schedule = () => {
      const now = Date.now();
      pendingSince ||= now;
      clearTimeout(timeout);
      timeout = ctx.setTimeout(
        () => {
          pendingSince = 0;
          reapply();
        },
        Math.max(0, Math.min(180, pendingSince + 1000 - now)),
      );
    };
    const observer = new MutationObserver(schedule);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "id", "data-testid", "data-component", "content", "style"],
    });
    ctx.addEventListener(document, "visibilitychange", () => {
      if (document.visibilityState === "visible") safelySync();
    });
    ctx.addEventListener(window, "wxt:locationchange", () => {
      clearTimeout(autoTimer);
      autoPendingKey = null;
      revision++;
      synced = false;
      cleaner.restore();
      state.hiddenCount = 0;
      schedule();
    });
    const listener = (
      message: { type?: string },
      sender: { id?: string },
      sendResponse: (reply: Reply<unknown>) => void,
    ) => {
      if (sender.id !== browser.runtime.id) return;
      const respond = async () => {
        if (message.type === "refresh" || message.type === "state") return sync();
        // Only compared for equality; very long tracking URLs must not fail validation.
        const place = {
          context: pageContext(document, location.href),
          url: location.href.slice(0, 4000),
        };
        if (message.type === "location") return place;
        if (message.type === "snapshot")
          return { ...place, candidates: collectCandidates(document) };
        throw new Error("Unknown page request.");
      };
      void respond().then(
        (data) => sendResponse({ ok: true, data }),
        () => sendResponse({ ok: false, error: "Page connection unavailable. Refresh this tab." }),
      );
      return true;
    };
    browser.runtime.onMessage.addListener(listener);
    ctx.onInvalidated(() => {
      revision++;
      clearTimeout(timeout);
      clearTimeout(autoTimer);
      observer.disconnect();
      cleaner.restore();
      browser.runtime.onMessage.removeListener(listener);
    });
    safelySync();
  },
});
