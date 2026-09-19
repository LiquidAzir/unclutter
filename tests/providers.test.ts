import assert from "node:assert/strict";
import test from "node:test";
import {
  CHUNK_SIZE,
  ENDPOINT,
  GATEWAY_MODEL,
  TYPESAFE_ENDPOINT,
  evaluate,
  evaluationCall,
  evaluationRequest,
  rulesFromAnswers,
} from "../lib/jev";
import type { Snapshot } from "../lib/model";
import { resolveProvider, smokeCredentials } from "../lib/providers";

const snapshot: Snapshot = {
  url: "https://example.com/article?token=private",
  context: { key: "synthetic", kind: "article", label: "article", origin: "https://example.com" },
  candidates: [
    {
      id: "e0",
      selector: "div.ad-banner",
      tag: "div",
      signals: "advertisement",
      text: "Advertisement",
      position: "static",
      count: 1,
    },
  ],
};
const result = (confidence = 0.95, probability = 0.96) => ({
  model: "jev-1.13.0",
  usage: { input_tokens: 100, output_tokens: 20 },
  answers: {
    e0: {
      type: "choice",
      choice: "ad",
      confidence,
      probabilities: {
        ad: probability,
        keep: 1 - probability,
        cookie: 0,
        promotion: 0,
        newsletter: 0,
        social: 0,
        uncertain: 0,
      },
    },
  },
});

test("TypeSafe construction uses System One, Bearer and jev-latest only", () => {
  const call = evaluationCall(snapshot, "synthetic-test-key", "typesafe");
  assert.equal(call.url, TYPESAFE_ENDPOINT);
  assert.equal(call.init.method, "POST");
  assert.deepEqual(call.init.headers, {
    Authorization: "Bearer synthetic-test-key",
    "Content-Type": "application/json",
  });
  const body = JSON.parse(String(call.init.body));
  assert.deepEqual(body, { ...evaluationRequest(snapshot), model: "jev-latest" });
  assert.ok(!String(call.init.body).includes("token=private"));
  assert.ok(!String(call.init.body).includes("synthetic-test-key"));
  assert.ok(call.init.signal instanceof AbortSignal);
});

test("Gateway construction uses the documented /v1/evaluate API with the model in the body", () => {
  const call = evaluationCall(snapshot, "synthetic-test-key");
  assert.equal(call.url, ENDPOINT);
  assert.equal(call.url, "https://ai-gateway.vercel.sh/v1/evaluate");
  assert.deepEqual(call.init.headers, {
    Authorization: "Bearer synthetic-test-key",
    "Content-Type": "application/json",
  });
  assert.deepEqual(JSON.parse(String(call.init.body)), {
    ...evaluationRequest(snapshot),
    model: GATEWAY_MODEL,
  });
  assert.equal(GATEWAY_MODEL, "typesafe-ai/jev");
});

test("large snapshots are split into bounded parallel requests and merged in order", async (t) => {
  const candidates = Array.from({ length: CHUNK_SIZE * 2 + 3 }, (_, i) => ({
    ...snapshot.candidates[0]!,
    id: `e${i}`,
    selector: `div.ad-slot${i}`,
  }));
  const sizes: number[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const ids = Object.keys(body.questions);
    sizes.push(ids.length);
    assert.deepEqual(
      body.state.elements.map((el: { id: string }) => el.id),
      ids,
    );
    return Response.json({
      answers: Object.fromEntries(
        ids.map((id) => [id, { type: "choice", choice: "ad", probabilities: { ad: 0.97 } }]),
      ),
    });
  });
  const rules = await evaluate({ ...snapshot, candidates }, "synthetic-test-key");
  assert.deepEqual(sizes, [CHUNK_SIZE, CHUNK_SIZE, 3]);
  assert.deepEqual(
    rules.map((rule) => rule.selector),
    candidates.map((c) => c.selector),
  );
  // One failed chunk rejects the whole analysis; nothing partial is saved.
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () =>
    ++calls === 2 ? new Response("", { status: 500 }) : Response.json({ answers: {} }),
  );
  await assert.rejects(evaluate({ ...snapshot, candidates }, "synthetic-test-key"));
});

test("probability split across clutter categories still hides; keep-leaning answers do not", () => {
  const answer = (probabilities: Record<string, number>) => ({
    answers: { e0: { type: "choice", choice: "ad", probabilities } },
  });
  assert.equal(
    rulesFromAnswers(answer({ ad: 0.55, promotion: 0.4, keep: 0.05 }), snapshot.candidates).length,
    1,
  );
  assert.deepEqual(
    rulesFromAnswers(
      answer({ ad: 0.55, promotion: 0.2, keep: 0.15, uncertain: 0.1 }),
      snapshot.candidates,
    ),
    [],
  );
});

test("provider JSON error messages are surfaced, bounded and key-free; network failures are explained", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json(
      { error: { message: `Insufficient credits for synthetic-test-key ${"x".repeat(500)}` } },
      { status: 402 },
    ),
  );
  await assert.rejects(evaluate(snapshot, "synthetic-test-key"), (error: Error) => {
    assert.match(error.message, /HTTP 402\. Check Gateway credits and model access\./);
    assert.match(error.message, /Provider said: .Insufficient credits for \[key\]/);
    assert.ok(!error.message.includes("synthetic-test-key"));
    assert.ok(error.message.length < 320);
    return true;
  });
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ detail: { message: "Must supply an API key!" } }, { status: 403 }),
  );
  await assert.rejects(
    evaluate(snapshot, "synthetic-test-key", "typesafe"),
    /Must supply an API key/,
  );
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("Failed to fetch");
  });
  await assert.rejects(
    evaluate(snapshot, "synthetic-test-key"),
    /Could not reach Vercel AI Gateway/,
  );
  t.mock.method(globalThis, "fetch", async () => {
    throw new DOMException("timed out", "TimeoutError");
  });
  await assert.rejects(evaluate(snapshot, "synthetic-test-key"), /timed out after 25 s/);
  t.mock.method(globalThis, "fetch", async () => new Response("<html>", { status: 200 }));
  await assert.rejects(evaluate(snapshot, "synthetic-test-key"), /unreadable response/);
});

test("stored provider resolution defaults missing/unknown values to Gateway", () => {
  for (const input of [undefined, null, "unknown", "", {}, 1, "vercel"])
    assert.equal(resolveProvider(input), "vercel");
  assert.equal(resolveProvider("typesafe"), "typesafe");
});

test("TypeSafe response ignores top-level metadata and enforces BOTH supplied confidence gates", () => {
  assert.equal(rulesFromAnswers(result(), snapshot.candidates).length, 1);
  assert.equal(rulesFromAnswers(result(0.9, 0.9), snapshot.candidates).length, 1);
  assert.deepEqual(rulesFromAnswers(result(0.89, 0.99), snapshot.candidates), []);
  assert.deepEqual(rulesFromAnswers(result(0.99, 0.89), snapshot.candidates), []);
  for (const confidence of [NaN, Infinity, -0.1, 1.1])
    assert.throws(() => rulesFromAnswers(result(confidence), snapshot.candidates));
  const noConfidence = {
    answers: { e0: { type: "choice", choice: "ad", probabilities: { ad: 0.99 } } },
  };
  assert.equal(rulesFromAnswers(noConfidence, snapshot.candidates).length, 1);
});

test("evaluate actually POSTs to TypeSafe and parses Choice payload into rules", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
    assert.equal(url, "https://api.typesafe.ai/v1/systemone");
    assert.equal(init.method, "POST");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer synthetic-test-key");
    assert.equal(JSON.parse(String(init.body)).model, "jev-latest");
    return Response.json(result());
  });
  assert.deepEqual(await evaluate(snapshot, "synthetic-test-key", "typesafe"), [
    { selector: "div.ad-banner", category: "ad", enabled: true },
  ]);
  assert.equal(fetch.mock.calls.length, 1);
});

test("HTTP errors are provider aware and never echo response bodies or keys", async (t) => {
  let status = 401;
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("private upstream response", { status }),
  );
  for (const provider of ["typesafe", "vercel"] as const) {
    for (status of [401, 403, 429, 500]) {
      const advice =
        status === 429
          ? "Rate limited. Try again later."
          : status === 500
            ? "Try again later."
            : provider === "typesafe"
              ? "Check your TypeSafe API key."
              : status === 401
                ? "Check your Gateway API key."
                : "Check Gateway credits and model access.";
      await assert.rejects(evaluate(snapshot, "synthetic-test-key", provider), {
        message: `Jev request failed: HTTP ${status}. ${advice}`,
      });
    }
  }
});

test("smoke credentials support direct aliases and reject mixed provider families", () => {
  assert.deepEqual(smokeCredentials({ JEV_KEY: " synthetic-test-key " }), {
    provider: "typesafe",
    key: "synthetic-test-key",
  });
  assert.deepEqual(smokeCredentials({ TYPESAFE_API_KEY: "synthetic-test-key" }), {
    provider: "typesafe",
    key: "synthetic-test-key",
  });
  assert.deepEqual(smokeCredentials({ AI_GATEWAY_API_KEY: "synthetic-test-key" }), {
    provider: "vercel",
    key: "synthetic-test-key",
  });
  assert.throws(
    () =>
      smokeCredentials({ JEV_KEY: "synthetic-test-key", AI_GATEWAY_API_KEY: "synthetic-test-key" }),
    /Set only one/,
  );
  assert.throws(
    () => smokeCredentials({ JEV_KEY: "first-test-value", TYPESAFE_API_KEY: "second-test-value" }),
    /differ/,
  );
  assert.throws(() => smokeCredentials({}), /Set JEV_KEY/);
});
