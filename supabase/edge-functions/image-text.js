// Supabase Edge Function: image-text
//
// Reads the text out of 1 to 5 photos for the Translator. DeepSeek (deepseek-flash, which
// accepts images) transcribes them, through the official API like text-import. The client
// then sends the transcription to the `translator` function, where DeepSeek translates it.
//
// Deploy via the Supabase dashboard (paste this file's contents), or with the CLI
// after placing it at supabase/functions/image-text/index.ts.
// Secrets:
//   DEEPSEEK_API_KEY = sk-...                       (official API, https://api.deepseek.com)
//   DEEPSEEK_MODEL   = optional, defaults to deepseek-flash (same as the other functions)
// SUPABASE_URL and SUPABASE_ANON_KEY are provided by the Supabase runtime.
//
// Request  (Authorization: Bearer <user access_token>; signed-in users only):
//   { images: ["data:image/jpeg;base64,...", ...] }   consecutive pages, 1 to 5
// Response:
//   { text }                      the transcription, paragraphs separated by "\n"
//   { error, detail? }            (4xx/5xx)

const DEEPSEEK_URL = "https://api.deepseek.com/chat/completions";
const DEEPSEEK_MODEL = Deno.env.get("DEEPSEEK_MODEL")?.trim() || "deepseek-flash";
const MAX_IMAGES = 5;                // keep in sync with the client
const MAX_IMAGE_CHARS = 8_000_000;   // ~6 MB per image once base64-encoded
const MAX_TOTAL_IMAGE_CHARS = 24_000_000;
const MAX_TOKENS = 4000;
const MAX_RETRIES = 2;               // transient upstream errors (429/5xx)
const MAX_TEXT_CHARS = 2000;         // the translator's input limit

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

// Resolves the signed-in user from the bearer token, or null.
async function getUser(req) {
  const auth = req.headers.get("Authorization") || "";
  const url = Deno.env.get("SUPABASE_URL");
  const anon = Deno.env.get("SUPABASE_ANON_KEY");
  if (!auth.startsWith("Bearer ") || !url || !anon) return null;
  const r = await fetch(`${url}/auth/v1/user`, { headers: { Authorization: auth, apikey: anon } });
  if (!r.ok) return null;
  const u = await r.json().catch(() => null);
  return u?.id ? u : null;
}

function parseModelJson(content) {
  const s = content.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try { return JSON.parse(s); } catch { /* fall through */ }
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a !== -1 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch { /* give up */ } }
  return null;
}

// POST to the official DeepSeek API with retries on 429/5xx/network errors. Thinking is
// disabled (it can leave `content` empty and eats the token budget) and JSON mode is on:
// the reply shape is described in the prompt, not enforced by a schema.
async function deepseek(key, body) {
  let lastErr;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const resp = await fetch(DEEPSEEK_URL, {
        method: "POST",
        headers: { "Authorization": `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: DEEPSEEK_MODEL,
          thinking: { type: "disabled" },
          response_format: { type: "json_object" },
          ...body,
        }),
      });
      if (resp.ok || (resp.status !== 429 && resp.status < 500)) return resp;
      lastErr = new Error(`DeepSeek ${resp.status}`);
    } catch (e) {
      lastErr = e;
    }
    if (attempt < MAX_RETRIES) await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
  }
  throw lastErr;
}

// Any language: the translator detects the source language itself. The output is fed
// straight into the translator, so it must contain ONLY the text printed in the image —
// anything else (a description, a comment, a label) would be translated as if it were text.
const OCR_PROMPT =
  "You are a strict OCR engine. Your ONLY job is to copy the text that is visibly written in the image(s). " +
  "Output nothing but that text.\n" +
  "Rules:\n" +
  "1. Never describe the image, the scene, objects, people, colours, layout or the type of document. " +
  "Never add titles, labels, introductions, comments, notes, explanations or guesses.\n" +
  "2. Copy the text exactly as written: same language and script, same characters (do not convert simplified/traditional), " +
  "same spelling and punctuation. Do not translate, correct, complete, summarise or reword anything.\n" +
  "3. Only text that is actually readable. Do not reconstruct cut-off, blurred or hidden words; skip what you cannot read rather than guessing.\n" +
  "4. Leave out what is not part of the message: page numbers, watermarks, logos, app or website interface elements " +
  "(status bar, time, battery, buttons, menus), decorative symbols, bullets and icons.\n" +
  "5. Keep the reading order. Put each paragraph, line of a dialogue or separate block of text (e.g. a sign, a menu item, a speech bubble) " +
  "on its own line, separated by a single line break (\\n); join lines that merely wrap inside the same sentence.\n" +
  "6. Several images are consecutive parts of one text, in order: return a single continuous transcription, " +
  "joining a sentence that continues from one image to the next.\n" +
  "7. If the image contains no readable text, return an empty string — never describe it instead.\n" +
  'Reply with JSON only, exactly in this shape: {"text":""}';

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const user = await getUser(req);
  if (!user) return json({ error: "Sign in required" }, 401);

  let images;
  try {
    ({ images } = await req.json());
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }
  if (!Array.isArray(images) || images.length < 1 || images.length > MAX_IMAGES) {
    return json({ error: `Send between 1 and ${MAX_IMAGES} images` }, 400);
  }
  let total = 0;
  for (const img of images) {
    if (typeof img !== "string" || !/^data:image\/(jpeg|png|webp);base64,/i.test(img)) {
      return json({ error: "Images must be base64 data URLs (jpeg, png or webp)" }, 400);
    }
    if (img.length > MAX_IMAGE_CHARS) return json({ error: "Image too large" }, 413);
    total += img.length;
  }
  if (total > MAX_TOTAL_IMAGE_CHARS) return json({ error: "Images too large" }, 413);

  const key = Deno.env.get("DEEPSEEK_API_KEY")?.trim();
  if (!key) return json({ error: "Server not configured" }, 500);

  let resp;
  try {
    resp = await deepseek(key, {
      temperature: 0,
      max_tokens: MAX_TOKENS,
      messages: [
        { role: "system", content: OCR_PROMPT },
        {
          role: "user",
          content: [
            { type: "text", text: "Transcribe only the text written in these image(s). No description, no comments." },
            ...images.map((url) => ({ type: "image_url", image_url: { url } })),
          ],
        },
      ],
    });
  } catch (e) {
    return json({ error: "Upstream request failed", detail: String(e) }, 502);
  }
  if (!resp.ok) {
    const detail = await resp.text().catch(() => "");
    return json({ error: `OCR failed (${resp.status})`, detail }, 502);
  }

  const data = await resp.json();
  const content = data?.choices?.[0]?.message?.content?.trim() || "";
  const parsed = parseModelJson(content);
  const text = (typeof parsed?.text === "string" ? parsed.text : content)
    .split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join("\n").trim();
  if (!text) return json({ error: "No text found in the image" }, 422);
  if (text.length > MAX_TEXT_CHARS) {
    return json({ error: `Text too long (max ${MAX_TEXT_CHARS} chars)`, text: text.slice(0, MAX_TEXT_CHARS) }, 413);
  }
  return json({ text });
});
