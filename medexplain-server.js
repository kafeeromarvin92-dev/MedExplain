"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

function loadEnvFile() {
  const envPath = path.join(__dirname, ".env");
  let contents;
  try {
    contents = fs.readFileSync(envPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }

  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || process.env[match[1]] !== undefined) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "");
    }
    process.env[match[1]] = value;
  }
}

loadEnvFile();

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8000);
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash";
const AI_TIMEOUT_MS = 120000;
const SUNBIRD_CONCURRENCY = 4;
const SUNBIRD_TRANSLATE_URL = "https://api.sunbird.ai/tasks/translate";
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_REQUEST_BYTES = 11 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const HTML_PATH = path.join(__dirname, "medexplain.html");
const UI_TRANSLATIONS_PATH = path.join(__dirname, "medexplain-ui.json");

function sendJson(response, status, value) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(value));
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    request.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (tooLarge) {
        reject(Object.assign(new Error("Image is too large. Choose an image smaller than 8 MB."), { status: 413 }));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("Request body must be valid JSON."), { status: 400 }));
      }
    });
    request.on("error", reject);
  });
}

function buildPrompt() {
  return `You are a careful medicine-label reader. This is a medicine label or prescription image.
Safety rules:
- Transcribe label and prescription text faithfully. Never invent a dose, frequency, duration, or time.
- Preserve the original wording, numbers, units, and uncertainty. Use "[unclear]" for illegible text.
- Keep label-stated purpose and warnings separate from general medicine information.
- For common_use, give a short, general, evidence-based common use only when the medicine identity is unambiguous from the visible name or a clearly recognized medicine name. Do not claim this is why this person was prescribed it. If identity is uncertain, return an empty string.
- For possible_warnings, include only a few well-established, medicine-specific safety considerations when identity is unambiguous. Do not invent personal contraindications, interactions, or diagnoses. This is not a complete list; return an empty array if unsure.
- In translations.en, populate common_use and possible_warnings with the same English content as the root fields. Translate those fields into each local language.
- Translate the visible instructions faithfully into simple English only. Do not add advice to the instructions.
- "3 times daily" is not three clock times. Populate schedule.times only for exact clock times explicitly printed in the image. Populate schedule.duration_days only for an explicit duration in the image; otherwise use null.
- Confidence is how legible and accurately transcribed the visible text is, not medical correctness or medicine-identity confidence. Use this rubric: 0.90-1.00 for crisp, clearly readable text; 0.75-0.89 for mostly clear text with minor uncertainty; 0.50-0.74 when important text is partly unclear; below 0.50 when much of the text cannot be read. Do not lower confidence merely because purpose or warnings are absent from the label.
- uncertain_fields should list only visible label or prescription fields whose text is genuinely unclear. Do not list fields that simply are not present on the label.
Return only valid JSON with exactly this shape:
{
  "source_text": "all legible text from the image",
  "medicine": "visible medicine name, or empty string",
  "strength": "visible strength, or empty string",
  "active_ingredient": "ingredient if clearly identifiable, otherwise empty string",
  "instructions_source": "exact visible instructions, using [unclear] when needed",
  "purpose_source": "purpose explicitly printed, or empty string",
  "warnings_source": ["only warnings explicitly printed"],
  "common_use": "brief general common use, or empty string",
  "possible_warnings": ["brief general safety considerations, or empty array"],
  "translations": {
    "en": {"purpose": "", "instructions": "", "warnings": [], "common_use": "", "possible_warnings": []},
    "lg": {"purpose": "", "instructions": "", "warnings": [], "common_use": "", "possible_warnings": []},
    "sw": {"purpose": "", "instructions": "", "warnings": [], "common_use": "", "possible_warnings": []},
    "nyn": {"purpose": "", "instructions": "", "warnings": [], "common_use": "", "possible_warnings": []}
  },
  "schedule": {"times": [], "duration_days": null},
  "confidence": 0.0,
  "uncertain_fields": []
}`;
}

async function translateWithSunbird(text, targetLanguage, token) {
  const upstream = await fetch(SUNBIRD_TRANSLATE_URL, {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + token,
      "Content-Type": "application/json"
    },
    signal: AbortSignal.timeout(AI_TIMEOUT_MS),
    body: JSON.stringify({
      source_language: "eng",
      target_language: targetLanguage,
      text
    })
  });
  let result;
  try {
    result = await upstream.json();
  } catch {
    throw new Error("Sunbird returned an unreadable translation response.");
  }
  if (!upstream.ok) {
    const message = result && result.detail
      ? result.detail
      : "Check the Sunbird token and API availability.";
    throw new Error("Sunbird translation failed: " + message);
  }
  const translatedText = result && result.output && result.output.translated_text;
  if (typeof translatedText !== "string" || !translatedText.trim()) {
    throw new Error("Sunbird returned no translated text.");
  }
  return translatedText;
}

async function runWithConcurrency(tasks, limit) {
  let nextTask = 0;
  const workerCount = Math.min(tasks.length, limit);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextTask < tasks.length) {
      const taskIndex = nextTask++;
      await tasks[taskIndex]();
    }
  });
  await Promise.all(workers);
}

async function addSunbirdTranslations(data, token) {
  if (!data || !data.translations || !data.translations.en) {
    throw new Error("Gemini returned no English translation to localize.");
  }
  const languageCodes = { lg: "lug", sw: "swa", nyn: "nyn" };
  const tasks = [];
  for (const [appCode, sunbirdCode] of Object.entries(languageCodes)) {
    const translated = {
      purpose: "",
      instructions: "",
      warnings: [],
      common_use: "",
      possible_warnings: []
    };
    data.translations[appCode] = translated;
    for (const field of ["purpose", "instructions", "common_use"]) {
      const source = data.translations.en[field];
      if (typeof source === "string" && source.trim()) {
        tasks.push(
          () => translateWithSunbird(source, sunbirdCode, token).then(value => {
            translated[field] = value;
          })
        );
      }
    }
    for (const field of ["warnings", "possible_warnings"]) {
      const warnings = data.translations.en[field];
      if (!Array.isArray(warnings)) continue;
      const sourceWarnings = warnings.filter(warning =>
        typeof warning === "string" && warning.trim()
      );
      translated[field] = new Array(sourceWarnings.length);
      sourceWarnings.forEach((warning, index) => {
        tasks.push(
          () => translateWithSunbird(warning, sunbirdCode, token).then(value => {
            translated[field][index] = value;
          })
        );
      });
    }
  }
  await runWithConcurrency(tasks, SUNBIRD_CONCURRENCY);
}

async function analyzeImage(request, response) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    sendJson(response, 503, {
      error: "The server has no Gemini API key configured. Set GEMINI_API_KEY in the server environment and restart it."
    });
    return;
  }
  const sunbirdToken = process.env.SUNBIRD_API_TOKEN;
  if (!sunbirdToken) {
    sendJson(response, 503, {
      error: "The server has no Sunbird token configured. Set SUNBIRD_API_TOKEN in the server environment and restart it."
    });
    return;
  }

  let body;
  try {
    body = await readJsonBody(request);
  } catch (error) {
    if (!response.destroyed) {
      sendJson(response, error.status || 400, { error: error.message || "Could not read the request." });
    }
    return;
  }

  const image = body && body.image;
  if (!image || !ALLOWED_MIME_TYPES.has(image.mimeType) || typeof image.data !== "string" ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(image.data)) {
    sendJson(response, 400, { error: "Choose a valid JPG, PNG, or WebP image." });
    return;
  }

  const imageBuffer = Buffer.from(image.data, "base64");
  if (!imageBuffer.length || imageBuffer.length > MAX_IMAGE_BYTES) {
    sendJson(response, 413, { error: "Choose an image smaller than 8 MB." });
    return;
  }

  const endpoint = new URL(
    "https://generativelanguage.googleapis.com/v1beta/models/" +
    encodeURIComponent(MODEL) + ":generateContent"
  );
  endpoint.searchParams.set("key", apiKey);

  let activeService = "Gemini";
  try {
    const upstream = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(AI_TIMEOUT_MS),
      body: JSON.stringify({
        contents: [{
          parts: [
            { text: buildPrompt() },
            { inlineData: { mimeType: image.mimeType, data: image.data } }
          ]
        }],
        generationConfig: { responseMimeType: "application/json" }
      })
    });
    const result = await upstream.json();
    if (!upstream.ok) {
      sendJson(response, upstream.status, {
        error: result && result.error && result.error.message
          ? result.error.message
          : "Gemini rejected the request. Check the configured model and API key."
      });
      return;
    }
    const parts = result && result.candidates && result.candidates[0] &&
      result.candidates[0].content && result.candidates[0].content.parts;
    const text = Array.isArray(parts)
      ? parts.map(part => typeof part.text === "string" ? part.text : "").join("")
      : "";
    if (!text) {
      sendJson(response, 502, { error: "Gemini returned no readable result. Try a clearer photo." });
      return;
    }
    const cleaned = text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, "").trim();
    let data;
    try {
      data = JSON.parse(cleaned);
    } catch {
      sendJson(response, 502, { error: "Gemini returned invalid JSON. Try again with a clearer photo." });
      return;
    }
    if (data && data.translations && data.translations.en) {
      const english = data.translations.en;
      if ((typeof english.common_use !== "string" || !english.common_use.trim()) &&
          typeof data.common_use === "string") {
        english.common_use = data.common_use;
      }
      if ((!Array.isArray(english.possible_warnings) || !english.possible_warnings.length) &&
          Array.isArray(data.possible_warnings)) {
        english.possible_warnings = data.possible_warnings;
      }
    }
    activeService = "Sunbird";
    await addSunbirdTranslations(data, sunbirdToken);
    sendJson(response, 200, { text: JSON.stringify(data) });
  } catch (error) {
    const timedOut = error && error.name === "TimeoutError";
    sendJson(response, timedOut ? 504 : 502, {
      error: timedOut
        ? activeService + " took longer than 120 seconds to respond. Try again; your selected photo is still available."
        : error.message || "Could not reach an AI service. Check the server's internet connection."
    });
  }
}

const server = http.createServer((request, response) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Cache-Control", "no-store");

  const requestUrl = new URL(request.url, "http://" + request.headers.host);
  if (request.method === "GET" && requestUrl.pathname === "/api/health") {
    sendJson(response, 200, { status: "ok" });
    return;
  }
  if (request.method === "POST" && requestUrl.pathname === "/api/analyze") {
    if (!request.headers["content-type"] ||
        !request.headers["content-type"].toLowerCase().startsWith("application/json")) {
      sendJson(response, 415, { error: "Expected an application/json request." });
      return;
    }
    analyzeImage(request, response);
    return;
  }
  if ((request.method === "GET" || request.method === "HEAD") &&
      requestUrl.pathname === "/ui-translations.json") {
    response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    fs.createReadStream(UI_TRANSLATIONS_PATH).pipe(response);
    return;
  }
  if ((request.method === "GET" || request.method === "HEAD") &&
      (requestUrl.pathname === "/" || requestUrl.pathname === "/medexplain.html")) {
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      "Permissions-Policy": "camera=(self), microphone=(), geolocation=()"
    });
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    fs.createReadStream(HTML_PATH).pipe(response);
    return;
  }
  sendJson(response, 404, { error: "Not found." });
});

server.listen(PORT, HOST, () => {
  console.log("MedExplain is available at http://" + HOST + ":" + PORT);
  console.log("Set GEMINI_API_KEY and SUNBIRD_API_TOKEN in this server's environment before analyzing photos.");
  console.log("Images are processed in memory and are not written to disk by this server.");
});

server.on("error", error => {
  console.error("MedExplain server failed:", error.message);
  process.exitCode = 1;
});
