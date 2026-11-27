// Supabase Edge Function: edit-phrase (admin only)
//
// Changes the hanzi of an existing row of `phrases` and regenerates the rest with DeepSeek:
//   1. Checks the caller is an admin (profiles.is_admin).
//   2. Safety checks: the new text must still contain every word the phrase is linked to
//      (word_phrase), and must not already exist as another phrase.
//   3. Asks DeepSeek for pinyin (words separated by spaces, punctuation kept), English
//      and Spanish translations.
//   4. Updates phrases.phrase / pinyin / meaning / meaning_es / count with the admin's own
//      token, so the "admin update" RLS policy (scripts/supabase_admin_edit_meaning.sql)
//      is enforced by the database too.
//
// Deploy via the Supabase dashboard (slug "edit-phrase") or the CLI at
// supabase/functions/edit-phrase/index.ts. Secrets (same as add-word):
//   DEEPSEEK_API_KEY, DEEPSEEK_MODEL (optional, defaults to deepseek-flash).
//
// Request  (Authorization: Bearer <user access_token>):  { id: 123, phrase: "他学习很努力。" }
// Response: { status: "updated", phrase: { id, phrase, pinyin, meaning, meaning_es } }  (200)
//           { error, detail? }                                                         (4xx/5xx)

const DEEPSEEK_URL = "https://api.deepseek.com/chat/completions";
const DEEPSEEK_MODEL = Deno.env.get("DEEPSEEK_MODEL")?.trim() || "deepseek-flash";
const MAX_PHRASE_CHARS = 80;
const MAX_RETRIES = 2;          // transient upstream errors (429/5xx)
const MAX_CONTENT_RETRIES = 1;  // extra DeepSeek calls when validation fails

const HAN_RE = /\p{Script=Han}/u;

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

const env = () => ({
  url: Deno.env.get("SUPABASE_URL"),
  anon: Deno.env.get("SUPABASE_ANON_KEY"),
});

async function getUser(auth) {
  const { url, anon } = env();
  if (!auth.startsWith("Bearer ") || !url || !anon) return null;
  const r = await fetch(`${url}/auth/v1/user`, { headers: { Authorization: auth, apikey: anon } });
  if (!r.ok) return null;
  const u = await r.json().catch(() => null);
  return u?.id ? u : null;
}

async function rest(auth, path) {
  const { url, anon } = env();
  const r = await fetch(`${url}/rest/v1/${path}`, { headers: { Authorization: auth, apikey: anon } });
  if (!r.ok) throw new Error(`REST ${path.split("?")[0]} ${r.status}: ${await r.text().catch(() => "")}`);
  return r.json();
}

async function isAdmin(auth, userId) {
  const rows = await rest(auth, `profiles?select=is_admin&id=eq.${encodeURIComponent(userId)}`).catch(() => []);
  return rows?.[0]?.is_admin === true;
}

function parseModelJson(content) {
  const s = content.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try { return JSON.parse(s); } catch { /* fall through */ }
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a !== -1 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch { /* give up */ } }
  return null;
}

async function deepseek(key, body) {
  let lastErr;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const resp = await fetch(DEEPSEEK_URL, {
        method: "POST",
        headers: { "Authorization": `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: DEEPSEEK_MODEL, thinking: { type: "disabled" }, ...body }),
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

const SYSTEM_PROMPT =
  "You are a Chinese lexicographer preparing example sentences for a Chinese learning app whose users read English or Spanish. " +
  "Simplified Chinese. Reply with JSON only: {\"pinyin\":\"\",\"meaning\":\"\",\"meaning_es\":\"\"} for the sentence you receive.\n" +
  "\"pinyin\": ONLY pinyin with tone marks, lowercase. The syllables of one word are written together, different words are separated by ONE space. " +
  "EVERY punctuation mark of the sentence is kept exactly as written (same full-width character, same position), attached to the word before it with a space after it. " +
  "No Chinese characters, no apostrophes. E.g. \"wǒ xǐhuan chī píngguǒ， yě xǐhuan chī xiāngjiāo。\" for 我喜欢吃苹果，也喜欢吃香蕉。\n" +
  "\"meaning\": natural English translation. \"meaning_es\": natural Spanish translation.";

const str = (v) => (typeof v === "string" ? v.trim() : "");
const marks = (s) => s.replace(/[\p{L}\p{N}\s]/gu, "");

function validate(parsed, phrase) {
  if (!parsed) return { invalid: "unparseable reply" };
  const pinyin = str(parsed.pinyin).replace(/['\u2019]/g, "").toLowerCase();
  const meaning = str(parsed.meaning);
  const meaning_es = str(parsed.meaning_es);
  if (!pinyin || !meaning || !meaning_es) return { invalid: "fields missing" };
  if (HAN_RE.test(pinyin)) return { invalid: "pinyin has hanzi" };
  if (marks(pinyin) !== marks(phrase)) return { invalid: "punctuation differs" };
  return { data: { pinyin, meaning, meaning_es } };
}

async function generate(key, phrase) {
  const resp = await deepseek(key, {
    max_tokens: 800,
    temperature: 0.3,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: phrase },
    ],
  });
  if (!resp.ok) {
    const detail = await resp.text().catch(() => "");
    return { error: json({ error: `DeepSeek failed (${resp.status})`, detail }, 502) };
  }
  const data = await resp.json();
  return validate(parseModelJson(data?.choices?.[0]?.message?.content?.trim() || ""), phrase);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const auth = req.headers.get("Authorization") || "";
  const user = await getUser(auth);
  if (!user) return json({ error: "Sign in required" }, 401);
  if (!(await isAdmin(auth, user.id))) return json({ error: "Not allowed" }, 403);

  let id, phrase;
  try {
    const body = await req.json();
    id = Number(body.id);
    phrase = str(body.phrase);
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }
  if (!Number.isInteger(id) || id < 1) return json({ error: '"id" must be a phrase id' }, 400);
  if (!phrase || !HAN_RE.test(phrase) || [...phrase].length > MAX_PHRASE_CHARS) {
    return json({ error: `"phrase" must contain Chinese text (max ${MAX_PHRASE_CHARS} characters)` }, 400);
  }

  const key = Deno.env.get("DEEPSEEK_API_KEY")?.trim();
  if (!key) return json({ error: "Server not configured" }, 500);

  try {
    const current = await rest(auth, `phrases?select=id,phrase&id=eq.${id}&limit=1`);
    if (!current.length) return json({ error: "Phrase not found" }, 404);
    if (current[0].phrase === phrase) return json({ error: "The phrase did not change" }, 400);

    // Another row with the same text would be a duplicate.
    const dup = await rest(auth, `phrases?select=id&phrase=eq.${encodeURIComponent(phrase)}&id=neq.${id}&limit=1`);
    if (dup.length) return json({ error: "That phrase already exists", detail: `id ${dup[0].id}` }, 409);

    // The phrase is an example of one or more words: it must keep containing all of them.
    const links = await rest(auth, `word_phrase?select=id_word&id_phrase=eq.${id}`);
    if (links.length) {
      const ids = [...new Set(links.map((l) => l.id_word))].join(",");
      const words = await rest(auth, `words?select=id,word&id=in.(${ids})`);
      const missing = words.filter((w) => !phrase.includes(w.word)).map((w) => w.word);
      if (missing.length) {
        return json({ error: "The phrase must contain its words", detail: missing.join(", ") }, 409);
      }
    }

    let gen;
    for (let attempt = 0; attempt <= MAX_CONTENT_RETRIES; attempt++) {
      gen = await generate(key, phrase);
      if (gen.error) return gen.error;
      if (!gen.invalid) break;
      console.error("edit-phrase attempt invalid:", gen.invalid);
    }
    if (gen.invalid) return json({ error: "DeepSeek returned incomplete data", detail: gen.invalid }, 502);

    const { url, anon } = env();
    const r = await fetch(`${url}/rest/v1/phrases?id=eq.${id}`, {
      method: "PATCH",
      headers: { Authorization: auth, apikey: anon, "Content-Type": "application/json", Prefer: "return=representation" },
      body: JSON.stringify({ phrase, ...gen.data, count: [...phrase].length }),
    });
    const out = await r.json().catch(() => null);
    if (!r.ok) return json({ error: "Database update failed", detail: out?.message || out }, 500);
    if (!Array.isArray(out) || out.length !== 1) return json({ error: "Not allowed" }, 403);   // RLS matched 0 rows
    const row = out[0];
    return json({
      status: "updated",
      phrase: { id: row.id, phrase: row.phrase, pinyin: row.pinyin, meaning: row.meaning, meaning_es: row.meaning_es },
    });
  } catch (e) {
    console.error("edit-phrase failed:", e);
    return json({ error: "Upstream request failed", detail: String(e) }, 502);
  }
});
