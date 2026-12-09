// Supabase Edge Function: translator
//
// Proxies translation requests to the official DeepSeek API, keeping the
// DeepSeek API key as a server-side secret (never shipped to the browser).
//
// Deploy via the Supabase dashboard (paste this file's contents), or with the
// CLI after placing it at supabase/functions/translator/index.ts.
// Secrets: DEEPSEEK_API_KEY=sk-...  (official API, https://api.deepseek.com)
//          DEEPSEEK_MODEL=optional, defaults to deepseek-flash (same as add-word)
//
// The browser calls this with the public Supabase anon key as the bearer token
// (same as any other Edge Function). The real DeepSeek key lives only here.

const DEEPSEEK_URL = "https://api.deepseek.com/chat/completions";
const MODEL = Deno.env.get("DEEPSEEK_MODEL")?.trim() || "deepseek-flash";
const MAX_CHARS = 2000;
const MAX_TOKENS = 4000;
const MAX_RETRIES = 2;         // retries on transient upstream errors (429/5xx)
const MAX_CONTENT_RETRIES = 1; // extra model calls when a reply fails validation

// Supported output languages. Chinese ("zh") is the rich mode (tokenized with
// per-word glosses); the others return a plain translation only.
const LANGS = { zh: "Simplified Chinese", en: "English", es: "Spanish" };

// Every token carries its gloss in BOTH English ("en") and Spanish ("es"), so the
// saved JSON is language-independent and the client picks the one it needs.

// A Chinese translation must contain Han characters. When the model fails it tends
// to echo the source words in the token "zh" fields, which then join into strings
// like "holaquétaltodobien" — this catches that so the reply is retried, not shown.
const HAN_RE = /[㐀-鿿豈-﫿]/;

// Chinese mode. Compact output keeps generated tokens (and therefore latency)
// low: the model returns just an array of [word, gloss] pairs — the full
// translation is reconstructed by joining the words, so it's never emitted twice.
// The JSON shape is described in the prompt (DeepSeek JSON mode). Each token has an
// English and a Spanish gloss.
const zhPrompt = () =>
  "You are a professional translator. " +
  "Translate the user message into natural, idiomatic Simplified Chinese that stays faithful to the source: keep its exact meaning, tone and register, add nothing, omit nothing, and use the word a native speaker would really choose (including measure words, particles and set expressions). " +
  "Then segment the Chinese into natural word-level tokens, using standard dictionary words (keep compounds and idioms whole). " +
  `Each token's "zh" field MUST contain Simplified Chinese characters (or a punctuation mark) only — never the source language; always translate, never echo the input. ` +
  `For each token: "zh" is one Chinese word (or punctuation mark); "en" and "es" give what THAT CHINESE WORD itself means in English and Spanish, as a dictionary would for its sense in this sentence — faithful to the Chinese characters, not a paraphrase of the original sentence. Use 1 word where possible, at most 3 for idioms, particles or compounds; no articles, no slashes or alternatives, just the single best meaning (empty strings for punctuation). ` +
  "No pinyin, no explanations. " +
  `Reply with JSON only, exactly in this shape: {"t":[{"zh":"","en":"","es":""}]}`;

// Segment mode: the user message is Chinese text that must NOT be translated. It is only cut
// into word tokens (same shape and glosses as the Chinese mode), so the sent message can be
// shown as tappable words. The client discards any reply whose tokens do not rebuild the text.
const segmentPrompt = () =>
  "You are a Chinese linguist. The user message is a text that contains Chinese. Do NOT translate it, do NOT correct it, do NOT convert between simplified and traditional: segment it exactly as written into natural word-level tokens, using standard dictionary words (keep compounds and idioms whole), in the same order. " +
  `Concatenating the "zh" fields of ALL tokens MUST reproduce the user message exactly, character by character, ignoring only spaces and line breaks (never output those). ` +
  `Every punctuation mark is its own token. A Latin word or a number (for example "iPhone" or "2024") stays whole as one token with empty glosses. ` +
  `For each Chinese token: "zh" is one Chinese word; "en" and "es" give what THAT CHINESE WORD itself means in English and Spanish, as a dictionary would for its sense in this sentence — faithful to the Chinese characters, not a paraphrase of the sentence. Use 1 word where possible, at most 3 for idioms, particles or compounds; no articles, no slashes or alternatives, just the single best meaning (empty strings for punctuation). ` +
  "No pinyin, no explanations. " +
  `Reply with JSON only, exactly in this shape: {"t":[{"zh":"","en":"","es":""}]}`;

// Plain mode (any non-Chinese target): just the translation, no tokens/glosses.
const plainPrompt = (langName) =>
  `You are a professional translator. Translate the user message into ${langName}. ` +
  "Return just the translated text — no explanations, no notes, no alternatives. " +
  'Reply with JSON only, exactly in this shape: {"translation":""}';

// Calls the official DeepSeek API in JSON mode (response_format json_object; the
// shape is described in the prompt, not enforced by a schema). Thinking is
// explicitly disabled: it can push the answer into a separate reasoning field,
// leaving content empty, and eats into the token budget. max_tokens is set
// explicitly so truncation on longer texts is bounded.
function callDeepSeek(key, text, system) {
  return fetch(DEEPSEEK_URL, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: MODEL,
      thinking: { type: "disabled" },
      temperature: 0.2,
      max_tokens: MAX_TOKENS,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        { role: "user", content: text },
      ],
    }),
  });
}

// Wraps callDeepSeek with a couple of retries on transient failures
// (network errors, 429 rate limit, 5xx). Non-transient errors (4xx other
// than 429) are returned immediately without retrying.
async function callDeepSeekWithRetry(key, text, system) {
  let lastErr;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const resp = await callDeepSeek(key, text, system);
      if (resp.ok) return resp;
      if (resp.status === 429 || resp.status >= 500) {
        lastErr = new Error(`DeepSeek ${resp.status}`);
        if (attempt < MAX_RETRIES) {
          await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
          continue;
        }
      }
      return resp; // non-retriable error status, return as-is
    } catch (e) {
      lastErr = e;
      if (attempt < MAX_RETRIES) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
        continue;
      }
    }
  }
  throw lastErr;
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// Extracts and parses the JSON object from a model reply that may be wrapped in
// a ```json code fence or padded with stray text. Returns the parsed object, or
// null if nothing parseable is found.
function parseModelJson(content) {
  // Strip a leading/trailing markdown code fence if present.
  let s = content.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try {
    return JSON.parse(s);
  } catch {
    // Fall back to the outermost { ... } block anywhere in the text.
    const start = s.indexOf("{");
    const end = s.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(s.slice(start, end + 1));
      } catch {
        /* give up */
      }
    }
    return null;
  }
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

// One full translation attempt: calls the model, parses its JSON and (for zh)
// rebuilds the translation from tokens. Returns one of:
//   { errorResponse }              — a hard failure to return to the client as-is
//   { invalid: true, finish_reason} — parsed but not a usable translation (retry)
//   { translation, tokens }         — a validated translation
// `expected` (segment mode): the tokens must rebuild this text, ignoring whitespace.
async function attemptTranslation(key, text, system, isZh, expected = null) {
  let resp;
  try {
    resp = await callDeepSeekWithRetry(key, text, system);
  } catch (e) {
    return { errorResponse: json({ error: "Upstream request failed", detail: String(e) }, 502) };
  }
  if (!resp.ok) {
    const detail = await resp.text().catch(() => "");
    return { errorResponse: json({ error: `DeepSeek ${resp.status}`, detail }, 502) };
  }

  const data = await resp.json();
  const choice = data?.choices?.[0];
  const content = choice?.message?.content?.trim();
  if (!content) {
    // Surface finish_reason so logs tell you why: "length" = truncated by
    // max_tokens, anything else = model genuinely returned nothing.
    console.error("Empty content from DeepSeek", { finish_reason: choice?.finish_reason, choice });
    return { invalid: true, finish_reason: choice?.finish_reason };
  }

  const parsed = parseModelJson(content);

  // Non-Chinese targets: plain translation, no tokens.
  if (!isZh) {
    const out = (typeof parsed?.translation === "string" && parsed.translation.trim())
      ? parsed.translation.trim()
      : content;
    if (!out) return { invalid: true, finish_reason: choice?.finish_reason };
    return { translation: out, tokens: null };
  }

  // Expand the compact pairs into { zh, gloss } tokens and rebuild the full
  // translation by joining the words. Accepts a bare [zh, gloss] tuple and the
  // legacy `en` key too, and degrades to the raw reply if nothing parses.
  let translation = "";
  let tokens = null;
  // The model is asked for {"t": [...]} but sometimes ignores the wrapper and
  // returns the bare array directly — accept that shape too.
  const pairs = Array.isArray(parsed) ? parsed
    : Array.isArray(parsed?.t) ? parsed.t
    : Array.isArray(parsed?.tokens) ? parsed.tokens
    : null;
  if (pairs) {
    tokens = pairs
      .map((p) => (Array.isArray(p) ? { zh: p[0], en: p[1], es: p[2] } : p))
      .filter((t) => t && typeof t.zh === "string" && t.zh.length)
      .map((t) => {
        const s = (v) => (typeof v === "string" ? v.trim() : "");
        return { zh: t.zh, en: s(t.en), es: s(t.es) };
      });
    translation = tokens.map((t) => t.zh).join("");
  }
  if (!translation) {
    // Couldn't parse tokens — use any translation field, else the raw reply.
    translation = typeof parsed?.translation === "string" && parsed.translation.trim()
      ? parsed.translation.trim()
      : content;
    tokens = null;
  }

  // Segment mode: the tokens must rebuild the source exactly (ignoring whitespace), otherwise
  // the model changed the text — invalid, so the caller retries instead of returning it.
  if (expected !== null && translation.replace(/\s+/g, "") !== expected.replace(/\s+/g, "")) {
    console.error("Segmentation does not rebuild the source", { contentPreview: content.slice(0, 300) });
    return { invalid: true, finish_reason: choice?.finish_reason };
  }

  // Validate: a Chinese translation must contain Han characters. Without them the
  // model echoed/garbled the input instead of translating — treat it as invalid so
  // the caller retries (and, failing that, returns an error) rather than showing it.
  if (!translation || !HAN_RE.test(translation)) {
    console.error("Invalid zh translation (no Han characters)", {
      finish_reason: choice?.finish_reason,
      contentPreview: content.slice(0, 300),
    });
    return { invalid: true, finish_reason: choice?.finish_reason };
  }

  return { translation, tokens };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let text, target, mode;
  try {
    ({ text, target, mode } = await req.json());
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }

  if (typeof text !== "string" || !text.trim()) {
    return json({ error: 'Missing "text"' }, 400);
  }
  if (text.length > MAX_CHARS) {
    return json({ error: `Text too long (max ${MAX_CHARS} chars)` }, 413);
  }
  // Default to Chinese for older clients that don't send a target. (Older clients
  // may still send a "gloss" field; it's ignored now that tokens carry both languages.)
  target = typeof target === "string" && LANGS[target] ? target : "zh";
  const isSegment = mode === "segment";   // segment-only: no translation (see segmentPrompt)
  const isZh = isSegment || target === "zh";
  const system = isSegment ? segmentPrompt() : isZh ? zhPrompt() : plainPrompt(LANGS[target]);

  const key = Deno.env.get("DEEPSEEK_API_KEY")?.trim();
  if (!key) return json({ error: "Server not configured" }, 500);

  // Retry the whole model call when a reply parses but fails validation (e.g. a
  // Chinese result with no Han characters) — the model is non-deterministic, so a
  // second attempt usually succeeds. Hard upstream errors return immediately.
  let result;
  for (let attempt = 0; attempt <= MAX_CONTENT_RETRIES; attempt++) {
    result = await attemptTranslation(key, text, system, isZh, isSegment ? text : null);
    if (result.errorResponse) return result.errorResponse;
    if (!result.invalid) break;
  }
  if (!result || result.invalid) {
    return json({ error: "Empty translation", finish_reason: result?.finish_reason }, 502);
  }

  return json({ translation: result.translation, tokens: result.tokens }, 200);
});
