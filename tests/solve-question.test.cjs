const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { registerHooks } = require("node:module");
const { pathToFileURL } = require("node:url");

const root = path.resolve(__dirname, "..");
const page = fs.readFileSync(path.join(root, "index.html"), "utf8");
const script = page.match(/<script>([\s\S]*?)<\/script>/)[1];

function createPage(solveResponse) {
  const elements = new Map();
  const requests = [];
  const context = vm.createContext({
    document: {
      getElementById(id) {
        if (!elements.has(id)) {
          elements.set(id, {
            disabled: false,
            textContent: "",
            innerHTML: "",
            listeners: {},
            addEventListener(event, callback) { this.listeners[event] = callback; }
          });
        }
        return elements.get(id);
      }
    },
    fetch: async (url, options) => {
      if (url === "./questions_bank.json") return Response.json([]);
      requests.push({ url, options });
      return solveResponse;
    }
  });
  vm.runInContext(script, context);
  vm.runInContext('selectedImageBase64 = "dGVzdA=="; selectedImageMime = "image/png";', context);
  return { elements, requests, solve: () => elements.get("solveImageBtn").listeners.click() };
}

test("image button posts to the API route and displays the function's answer", async () => {
  const page = createPage(Response.json({ answer: "الإجابة ٤ < ٥", matchedFromBank: false, matchesCount: 0 }));
  await page.solve();
  assert.equal(page.requests[0].url, "/api/solve-question");
  assert.equal(page.requests[0].options.method, "POST");
  assert.equal(page.requests[0].options.headers.Accept, "application/json");
  assert.deepEqual(JSON.parse(page.requests[0].options.body), { imageBase64: "dGVzdA==", mimeType: "image/png" });
  assert.match(page.elements.get("imageResult").innerHTML, /الإجابة ٤ &lt; ٥/);
  assert.equal(page.elements.get("imageStatus").textContent, "تمت المعالجة بنجاح.");
  assert.equal(page.elements.get("solveImageBtn").disabled, false);
});

for (const status of [401, 403, 404, 502]) {
  test(`HTML response (${status}) displays an actionable message without parsing HTML as JSON`, async () => {
    const response = new Response("<!DOCTYPE html><title>Login Redirect</title>", { status, headers: { "Content-Type": "text/html" } });
    let parsed = false;
    response.json = async () => { parsed = true; throw new Error("Unexpected token '<'"); };
    const page = createPage(response);
    await page.solve();
    assert.equal(parsed, false);
    assert.match(page.elements.get("imageStatus").textContent, status === 401 || status === 403 ? /سجّل الدخول/ : /خدمة الحل غير متاحة/);
    assert.equal(page.elements.get("imageResult").innerHTML, "");
    assert.equal(page.elements.get("solveImageBtn").disabled, false);
  });
}

test("JSON errors from the function are displayed", async () => {
  const page = createPage(Response.json({ error: "تعذر معالجة الصورة" }, { status: 400 }));
  await page.solve();
  assert.match(page.elements.get("imageStatus").textContent, /تعذر معالجة الصورة/);
  assert.equal(page.elements.get("solveImageBtn").disabled, false);
});

test("malformed JSON and missing answers do not display a success result", async () => {
  for (const response of [
    new Response("<!DOCTYPE html>", { headers: { "Content-Type": "application/json" } }),
    Response.json({}),
    Response.json(null),
    Response.json({ answer: " " })
  ]) {
    const page = createPage(response);
    await page.solve();
    assert.match(page.elements.get("imageStatus").textContent, /تعذر حل السؤال الآن/);
    assert.equal(page.elements.get("imageResult").innerHTML, "");
    assert.equal(page.elements.get("solveImageBtn").disabled, false);
  }
});

let solverImportId = 0;
async function loadSolver(generateContent) {
  const id = ++solverImportId;
  const symbol = Symbol.for(`exam-solver.test.sdk.${id}`);
  globalThis[symbol] = class GoogleGenAI {
    constructor(options) {
      assert.deepEqual(options, {});
      this.models = { generateContent };
    }
  };
  const sdkUrl = `data:text/javascript,${encodeURIComponent(`export const GoogleGenAI = globalThis[Symbol.for("exam-solver.test.sdk.${id}")];`)}`;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      return specifier === "@google/genai"
        ? { url: sdkUrl, shortCircuit: true }
        : nextResolve(specifier, context);
    }
  });
  try {
    const url = pathToFileURL(path.join(root, "netlify/functions/solve-question.js"));
    return (await import(`${url.href}?test=${id}`)).default;
  } finally {
    hooks.deregister();
    delete globalThis[symbol];
  }
}

function request(body, method = "POST") {
  return new Request("https://example.test/.netlify/functions/solve-question", {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body })
  });
}

test("modern function returns JSON for rejected requests without contacting AI", async () => {
  const handler = await loadSolver(async () => { assert.fail("AI must not be called for invalid requests"); });
  for (const [req, status] of [
    [request(undefined, "GET"), 405],
    [request("{}"), 400],
    [request("<!DOCTYPE html>"), 400],
    [request("null"), 400],
    [request("[]"), 400],
    [request('{"question":42}'), 400],
    [request('{"imageBase64":42}'), 400]
  ]) {
    const response = await handler(req);
    assert.ok(response instanceof Response);
    assert.equal(response.status, status);
    assert.match(response.headers.get("Content-Type"), /application\/json/);
    assert.equal(typeof (await response.json()).error, "string");
  }
  const preflight = await handler(request(undefined, "OPTIONS"));
  assert.equal(preflight.status, 204);
  assert.equal(await preflight.text(), "");
});

test("modern function solves images using the zero-config SDK and preserves the response contract", async () => {
  let calls = 0;
  const handler = await loadSolver(async (payload) => {
    calls++;
    assert.equal(payload.model, "gemini-3-flash-preview");
    assert.equal(payload.contents[0].parts[1].inlineData.data, "dGVzdA==");
    assert.equal(payload.contents[0].parts[1].inlineData.mimeType, "image/png");
    return { text: " الإجابة ٤ " };
  });
  const response = await handler(request(JSON.stringify({ imageBase64: "data:image/png;base64,dGVzdA==", mimeType: "image/png" })));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type"), /application\/json/);
  assert.deepEqual(await response.json(), { answer: "الإجابة ٤", matchedFromBank: false, matchesCount: 0 });
  assert.equal(calls, 1);
});

test("AI failures return JSON without exposing upstream error details", async () => {
  const handler = await loadSolver(async () => {
    throw Object.assign(new Error("upstream diagnostic detail"), { status: 429 });
  });
  const response = await handler(request('{"question":"اختبار"}'));
  assert.equal(response.status, 429);
  assert.match(response.headers.get("Content-Type"), /application\/json/);
  const data = await response.json();
  assert.equal(typeof data.error, "string");
  assert.doesNotMatch(JSON.stringify(data), /upstream diagnostic detail/);
});
