// Supabase Edge Function: add-word (admin only)
//
// Adds a new word to the dictionary from just its hanzi + HSK level:
//   1. Rejects the word if it already exists in `words`.
//   2. Finds which of its characters are missing from `chars`.
//   3. Asks DeepSeek for the word data (pinyin, meanings, POS), the data of every
//      missing character (pinyin, meanings, POS, radical, strokes, components) and
//      5 example phrases (pinyin + EN/ES translations).
//   4. Writes everything in one transaction through the SQL function
//      public.admin_add_word (supabase/schema/functions/admin_add_word.sql), called with the
//      admin's own token, so the is_admin() check runs in the database too.
//
// Deploy via the Supabase dashboard (paste this file's contents, slug "add-word"),
// or with the CLI after placing it at supabase/functions/add-word/index.ts.
// Secrets (already used by text-import):
//   DEEPSEEK_API_KEY = sk-...   (official API, https://api.deepseek.com)
//   DEEPSEEK_MODEL   = optional, defaults to deepseek-flash
// SUPABASE_URL and SUPABASE_ANON_KEY are provided by the Supabase runtime.
//
// Request  (Authorization: Bearer <user access_token>):  { word: "学习", hsk: 1 }
// Response: { status: "exists", word }                                    (200)
//           { status: "created", word, chars: [...], char_ids: [...], phrases: 5 } (200)
//           { error, detail? }                                            (4xx/5xx)

const DEEPSEEK_URL = "https://api.deepseek.com/chat/completions";
const DEEPSEEK_MODEL = Deno.env.get("DEEPSEEK_MODEL")?.trim() || "deepseek-flash";
const MAX_WORD_CHARS = 8;
const MAX_ANTONYM_CHARS = 4;     // longest antonym stored; anything else is saved as NULL
const PHRASE_COUNT = 5;          // phrases saved per word
const PHRASE_REQUEST = 8;        // asked from the model: extra ones absorb the few that fail validation
const MIN_PHRASES = 3;           // fewer valid ones than this and the reply is retried
const MAX_TOKENS = 6000;
const MAX_RETRIES = 2;          // transient upstream errors (429/5xx)
const MAX_CONTENT_RETRIES = 2;  // extra DeepSeek calls when validation fails

// A word is Han characters only (CJK unified + extensions + compatibility).
const HAN_ONLY_RE = /^\p{Script=Han}+$/u;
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

// Resolves the signed-in user from the bearer token, or null.
async function getUser(auth) {
  const { url, anon } = env();
  if (!auth.startsWith("Bearer ") || !url || !anon) return null;
  const r = await fetch(`${url}/auth/v1/user`, { headers: { Authorization: auth, apikey: anon } });
  if (!r.ok) return null;
  const u = await r.json().catch(() => null);
  return u?.id ? u : null;
}

// PostgREST GET with the caller's token (RLS: public read on the dictionary
// tables, own-row read on profiles).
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

// PostgREST `in.(...)` list with every value double-quoted.
const inList = (values) => encodeURIComponent(`(${values.map((v) => `"${v.replace(/"/g, '\\"')}"`).join(",")})`);

function parseModelJson(content) {
  const s = content.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try { return JSON.parse(s); } catch { /* fall through */ }
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a !== -1 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch { /* give up */ } }
  return null;
}

// POST to the official DeepSeek API with retries on 429/5xx/network errors.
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

// ── Prompt ──────────────────────────────────────────────────────────────────
function buildPrompt({ word, missing, posTags, radicals, components }) {
  const posList = posTags.map((t) => `${t.pos} = ${t.description}`).join("; ");
  const charPart = missing.length
    ? `"chars": one object for EACH of these characters, in this order: ${missing.join(" ")}. Fields: ` +
      `"char" (the character), "pinyin" (one syllable with tone mark, lowercase, e.g. "xué"), ` +
      `"meaning" (short English dictionary gloss: senses separated by commas, groups by semicolons, e.g. "learning, knowledge; school"), ` +
      `"meaning_es" (the same in Spanish, e.g. "aprendizaje, conocimiento; escuela"), ` +
      `"pos" (its most common part of speech, one code from the POS list), ` +
      `"radical" (its Kangxi radical, written EXACTLY as one glyph of the RADICALS list), ` +
      `"stroke" (total stroke count of the simplified character, integer), ` +
      `"components" (its visual building blocks, 1 to 5 glyphs, each written EXACTLY as one glyph of the COMPONENTS list; ` +
      `prefer the largest meaningful parts, e.g. 好 = ["女","子"], 学 = ["⺍","冖","子"]). ` +
      `RADICALS: ${radicals.join(" ")}\nCOMPONENTS: ${components.join(" ")}\n`
    : `"chars": an empty array [].\n`;

  return (
    "You are a Chinese lexicographer preparing dictionary entries for a Chinese learning app whose users read English or Spanish. " +
    "Use Simplified Chinese only. Reply with JSON only, no comments.\n" +
    `WORD: ${word}\n` +
    `POS list: ${posList}\n\n` +
    "Return an object with exactly these keys:\n" +
    `"word": { "pinyin", "meaning", "meaning_es", "pos", "antonym" } for ${word}. ` +
    `"pinyin": tone marks, lowercase, one space between syllables (e.g. "xué xí"). ` +
    `"meaning": short English dictionary gloss, senses separated by commas (e.g. "to learn, to study"). ` +
    `"meaning_es": Spanish gloss, senses separated by "; " (e.g. "aprender; estudiar"). ` +
    `"pos": one code from the POS list. ` +
    `"antonym": OPTIONAL. The most common antonym of ${word}, as ONE Simplified Chinese word of at most ${MAX_ANTONYM_CHARS} characters, written in hanzi only ` +
    `(e.g. "大" → "小", "现在" → "过去", "工作" → "休息"). It must differ from ${word}. ` +
    `If ${word} has no real antonym (particles, pronouns, measure words, most concrete nouns), return null. Never invent one.\n` +
    charPart +
    `"phrases": exactly ${PHRASE_REQUEST} different example sentences that each contain ${word}, written exactly like that. ` +
    `Only when ${word} is a separable verb-object or an idiom (e.g. 炒鱿鱼 → 炒了他的鱿鱼) may a few words come between its characters, and then all its characters must still appear in order. ` +
    `They must be the most common ways ${word} is really used in everyday life: the sentences native speakers actually say in daily situations ` +
    "(home, family, friends, work, shopping, food, travel, health, messaging), showing its most frequent meanings and its most frequent collocations, " +
    "in plain, natural, colloquial Chinese. Not textbook-style, not literary, not contrived to show off the word. " +
    "Lean towards a basic level, so that they are easy for a learner to understand and learn from: high-frequency everyday words, simple and common grammar patterns, " +
    `short clear clauses, whatever the difficulty of ${word} itself. This is a tendency, not a hard rule: if the most common use of ${word} needs a less basic word or structure, use it rather than distort the sentence. ` +
    "Order them from the shortest (about 6 characters) to the longest (about 18 characters). " +
    "Each sentence ends with Chinese punctuation (。！？) and uses full-width punctuation inside. " +
    `Fields: "phrase" (the sentence), "pinyin" (ONLY pinyin with tone marks, lowercase: the syllables of one word written together, words separated by single spaces, ` +
    `and EVERY punctuation mark of the sentence kept exactly as written in "phrase" (same full-width character, same position), attached to the word before it with a space after it. ` +
    `No Chinese characters, no digits-to-words, no extra symbols; e.g. "tā xuéxí hěn nǔlì。" for 他学习很努力。 and "wǒ xǐhuan chī píngguǒ， yě xǐhuan chī xiāngjiāo。" for 我喜欢吃苹果，也喜欢吃香蕉。), "meaning" (natural English translation), "meaning_es" (natural Spanish translation).\n` +
    'Shape: {"word":{"pinyin":"","meaning":"","meaning_es":"","pos":"","antonym":null},"chars":[{"char":"","pinyin":"","meaning":"","meaning_es":"","pos":"","radical":"","stroke":0,"components":[""]}],' +
    '"phrases":[{"phrase":"","pinyin":"","meaning":"","meaning_es":""}]}'
  );
}

// The antonym to store, or null.
function validAntonym(a, word) {
  return HAN_ONLY_RE.test(a) && [...a].length <= MAX_ANTONYM_CHARS && a !== word ? a : null;
}

// Does the sentence use the word? Exactly, or split by a few words (separable verbs / idioms:
// 炒鱿鱼 -> 炒了他的鱿鱼), with all its characters in order.
function usesWord(phrase, word) {
  if (phrase.includes(word)) return true;
  const chars = [...word];
  return chars.length >= 2 && new RegExp(chars.join(".{0,6}"), "u").test(phrase);
}

const str = (v) => (typeof v === "string" ? v.trim() : "");

// Validates and normalises the model reply. Returns { data } or { invalid }.
function validate(parsed, { word, missing, posSet, radicalSet, componentSet }) {
  const w = parsed?.word;
  if (!w || !str(w.pinyin) || !str(w.meaning) || !str(w.meaning_es)) return { invalid: "word fields missing" };
  const wordData = {
    pinyin: str(w.pinyin).toLowerCase(),
    meaning: str(w.meaning),
    meaning_es: str(w.meaning_es),
    pos: posSet.has(str(w.pos)) ? str(w.pos) : null,
    // Optional: one Han-only word of at most MAX_ANTONYM_CHARS characters, other than the word
    // itself. Anything else (missing, null, too long, not hanzi) is simply saved as NULL.
    antonym: validAntonym(str(w.antonym), word),
  };

  const byChar = new Map((Array.isArray(parsed.chars) ? parsed.chars : []).map((c) => [str(c?.char), c]));
  const chars = [];
  for (const ch of missing) {
    const c = byChar.get(ch);
    if (!c || !str(c.pinyin) || !str(c.meaning) || !str(c.meaning_es)) return { invalid: `char ${ch} missing` };
    const stroke = Number.parseInt(c.stroke, 10);
    chars.push({
      char: ch,
      pinyin: str(c.pinyin).toLowerCase(),
      meaning: str(c.meaning),
      meaning_es: str(c.meaning_es),
      pos: posSet.has(str(c.pos)) ? str(c.pos) : null,
      radical: radicalSet.has(str(c.radical)) ? str(c.radical) : null,
      stroke: stroke > 0 && stroke < 70 ? stroke : null,
      components: [...new Set((Array.isArray(c.components) ? c.components : []).map(str).filter((x) => componentSet.has(x)))],
    });
  }

  // Phrases: keep every valid one, then pick PHRASE_COUNT spread over the list (it goes short -> long).
  const seen = new Set();
  const valid = [];
  const rejected = { noWord: 0, incomplete: 0, pinyin: 0, duplicate: 0 };   // why, for the logs
  const marks = (s) => s.replace(/[\p{L}\p{N}\s]/gu, "");
  for (const p of Array.isArray(parsed.phrases) ? parsed.phrases : []) {
    const phrase = str(p?.phrase);
    if (!phrase || !HAN_RE.test(phrase) || !usesWord(phrase, word)) { rejected.noWord++; continue; }
    if (seen.has(phrase)) { rejected.duplicate++; continue; }
    if (!str(p.pinyin) || !str(p.meaning) || !str(p.meaning_es)) { rejected.incomplete++; continue; }
    // The pinyin must keep the sentence's punctuation (same marks, same order) and no hanzi.
    if (HAN_RE.test(p.pinyin) || marks(phrase) !== marks(str(p.pinyin))) { rejected.pinyin++; continue; }
    seen.add(phrase);
    valid.push({ phrase, pinyin: str(p.pinyin).toLowerCase(), meaning: str(p.meaning), meaning_es: str(p.meaning_es) });
  }
  if (valid.length < MIN_PHRASES) {
    return { invalid: `only ${valid.length} valid phrases (rejected: ${JSON.stringify(rejected)})` };
  }
  const phrases = valid.length <= PHRASE_COUNT
    ? valid
    : Array.from({ length: PHRASE_COUNT }, (_, i) => valid[Math.round(i * (valid.length - 1) / (PHRASE_COUNT - 1))]);

  return { data: { ...wordData, chars, phrases } };
}

async function generate(key, ctx) {
  const resp = await deepseek(key, {
    max_tokens: MAX_TOKENS,
    temperature: 0.3,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: buildPrompt(ctx) },
      { role: "user", content: ctx.word },
    ],
  });
  if (!resp.ok) {
    const detail = await resp.text().catch(() => "");
    return { error: json({ error: `DeepSeek failed (${resp.status})`, detail }, 502) };
  }
  const data = await resp.json();
  const parsed = parseModelJson(data?.choices?.[0]?.message?.content?.trim() || "");
  if (!parsed) return { invalid: "unparseable reply" };
  return validate(parsed, ctx);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const auth = req.headers.get("Authorization") || "";
  const user = await getUser(auth);
  if (!user) return json({ error: "Sign in required" }, 401);
  if (!(await isAdmin(auth, user.id))) return json({ error: "Not allowed" }, 403);

  let word, hsk;
  try {
    const body = await req.json();
    word = str(body.word);
    hsk = Number(body.hsk);
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }
  const chars = [...word];
  if (!word || !HAN_ONLY_RE.test(word) || chars.length > MAX_WORD_CHARS) {
    return json({ error: `"word" must be 1 to ${MAX_WORD_CHARS} Chinese characters` }, 400);
  }
  if (!Number.isInteger(hsk) || hsk < 1 || hsk > 7) return json({ error: '"hsk" must be 1 to 7' }, 400);

  const key = Deno.env.get("DEEPSEEK_API_KEY")?.trim();
  if (!key) return json({ error: "Server not configured" }, 500);

  try {
    // 1. Cheap existence check before spending DeepSeek credits (re-checked in SQL).
    const existing = await rest(auth, `words?select=id,word,pinyin,hsk&word=eq.${encodeURIComponent(word)}&limit=1`);
    if (existing.length) return json({ status: "exists", word: existing[0] });

    // 2. Which characters are missing?
    const unique = [...new Set(chars)];
    const found = await rest(auth, `chars?select=char&char=in.${inList(unique)}`);
    const have = new Set(found.map((r) => r.char));
    const missing = unique.filter((c) => !have.has(c));

    const [posTags, radicals, components] = await Promise.all([
      rest(auth, "pos_tags?select=pos,description"),
      missing.length ? rest(auth, "radicals?select=radical&order=id") : [],
      missing.length ? rest(auth, "components?select=component&order=id") : [],
    ]);
    const ctx = {
      word, hsk, missing, posTags,
      radicals: radicals.map((r) => r.radical),
      components: components.map((c) => c.component).filter(Boolean),
      posSet: new Set(posTags.map((t) => t.pos)),
      radicalSet: new Set(radicals.map((r) => r.radical)),
      componentSet: new Set(components.map((c) => c.component).filter(Boolean)),
    };

    // 3. DeepSeek, with one retry when the reply fails validation.
    let gen;
    for (let attempt = 0; attempt <= MAX_CONTENT_RETRIES; attempt++) {
      gen = await generate(key, ctx);
      if (gen.error) return gen.error;
      if (!gen.invalid) break;
      console.error("add-word attempt invalid:", gen.invalid);
    }
    if (gen.invalid) return json({ error: "DeepSeek returned incomplete data", detail: gen.invalid }, 502);

    // 4. Atomic insert (the SQL function checks is_admin() again).
    const { url, anon } = env();
    const r = await fetch(`${url}/rest/v1/rpc/admin_add_word`, {
      method: "POST",
      headers: { Authorization: auth, apikey: anon, "Content-Type": "application/json" },
      body: JSON.stringify({ p: { word, hsk, ...gen.data } }),
    });
    const out = await r.json().catch(() => null);
    if (!r.ok) return json({ error: "Database insert failed", detail: out?.message || out }, 500);
    return json(out);
  } catch (e) {
    console.error("add-word failed:", e);
    return json({ error: "Upstream request failed", detail: String(e) }, 502);
  }
});
