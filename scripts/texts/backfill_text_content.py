"""
Rellena texts.content (frases, pinyin y traducciones EN/ES) de los textos que ya existen.

Es lo mismo que hace la Edge Function `text-import` al crear un texto nuevo, pero a partir
del texto ya guardado en vez de una foto. TODO lo genera DeepSeek (API oficial):
  - las frases de cada párrafo,
  - por cada palabra: pinyin (según el contexto), significado en inglés y en español,
  - por cada frase: traducción al inglés y al español.

MIGRACIÓN DE UNA SOLA VEZ: lee la columna `texts.text`, que desaparece al ejecutar el
migración de la tabla texts (ver supabase/schema/tables/texts.sql). Después de eso este script ya no sirve
(un texto nuevo se crea con text-import, que ya devuelve el content).

Las palabras (tokens) son las que ya tiene `texts.text` (los trozos separados por "|"), para
no desalinear el audio ni el diccionario. Antes de guardar se comprueba que las palabras de
cada párrafo, unidas, reproducen el párrafo exacto; si no, se reintenta y, si sigue mal, ese
texto se omite sin tocar nada.

NO modifica `text`, `text_en`, `text_es` ni el audio. Solo escribe la columna `content`.

Requisitos: Python 3 (solo biblioteca estándar). Antes, una vez, la columna:
    alter table public.texts add column if not exists content jsonb;

Uso (PowerShell):
    $env:SUPABASE_SERVICE_ROLE_KEY = "<service_role key>"
    $env:DEEPSEEK_API_KEY = "sk-..."
    python scripts/texts/backfill_text_content.py --ids 26 --dry-run --out scripts/data/content_preview
    python scripts/texts/backfill_text_content.py --ids 26          # un texto, guardando
    python scripts/texts/backfill_text_content.py                   # todos los que no tienen content
    python scripts/texts/backfill_text_content.py --force           # también los que ya tienen

--dry-run llama a DeepSeek (gasta créditos) pero NO escribe en la base de datos; con --out
guarda el JSON de cada texto en esa carpeta para revisarlo.

Después de rellenar, vuelve a ejecutar scripts/texts/build_text_audio.py: usa las mismas frases
que el lector (las de content) y solo genera los clips que falten.
"""

import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

DEEPSEEK_URL = "https://api.deepseek.com/chat/completions"
DEEPSEEK_MODEL = os.environ.get("DEEPSEEK_MODEL", "").strip() or "deepseek-flash"
WORKERS = 4             # párrafos de un texto que se convierten a la vez (una llamada por párrafo)
MAX_TOKENS = 16000
MAX_RETRIES = 2          # errores transitorios (429 / 5xx / red)
CONTENT_RETRIES = 1      # llamadas extra cuando la validación falla

SEP = "|"
HAN = re.compile(r"[\u3400-\u9fff\uf900-\ufaff\U00020000-\U0003134f]")
PARA_SPLIT = re.compile(r"(?:\r?\n|\\n|\u2028|\u2029)+")

PROMPT = (
    "You prepare Chinese reading passages for language learners. The user gives a JSON object "
    "{\"paragraphs\":[...]} whose items are Chinese paragraphs already segmented into words with | between words. "
    "Return, for EACH item, an object with its \"i\" (the 0-based position of the item in the input) and the paragraph's "
    "\"sentences\", in order (never merge or split paragraphs, never skip one), as a careful reader would: a sentence ends at 。！？… (a closing quote or bracket "
    "right after it stays with that sentence); a speaker label such as 飞龙： stays in the sentence it introduces. "
    "Never leave a sentence empty. "
    "Keep the given words as the tokens: do not merge, split, reorder, add, drop or change any of them "
    "(each punctuation mark is its own token, as given). Concatenating the \"zh\" values of ALL tokens of ALL "
    "sentences of a paragraph MUST reproduce the paragraph exactly. "
    "Every token has \"py\": its pinyin with tone marks (for example 电脑 -> \"diàn nǎo\"), syllables separated by a "
    "single space, read in the context of the sentence so that characters with several readings get the right one "
    "(了 -> le or liǎo, 行 -> xíng or háng, 得 -> de or dé); neutral tones without a mark (de, le); empty string for "
    "punctuation marks, digits and Latin letters. "
    "Every token also has \"en\" and \"es\": what THAT Chinese word itself means in English and in Spanish, as a "
    "dictionary would for its sense in this sentence (faithful to the Chinese, 1 word where possible, at most 3 for "
    "idioms, particles or compounds; no articles, no slashes or alternatives); empty strings for punctuation marks. "
    "Every sentence has \"en\" and \"es\": a natural translation of that sentence into English and Spanish, keeping "
    "the same punctuation style (quotes, colons, question and exclamation marks). "
    "No explanations. "
    'Reply with JSON only, exactly in this shape: {"paragraphs":[{"i":0,"sentences":[{"tokens":'
    '[{"zh":"","py":"","en":"","es":""}],"en":"","es":""}]}]}'
)


def paragraphs_of(s):
    return [p.strip() for p in PARA_SPLIT.split(str(s or "")) if p.strip()]


def chunks_of(paragraph):
    return [c for c in paragraph.split(SEP) if c.strip()] if SEP in paragraph else [paragraph]


# ── HTTP ──────────────────────────────────────────────────────────────────────
def http(method, url, headers=None, body=None, timeout=60):
    req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()
    except (urllib.error.URLError, TimeoutError) as e:
        return 0, str(e).encode("utf-8")


def read_supa_url():
    url = os.environ.get("SUPABASE_URL")
    if url:
        return url.rstrip("/")
    with open(os.path.join(ROOT, "public", "js", "config.js"), encoding="utf-8") as f:
        m = re.search(r"SUPA_URL\s*=\s*'([^']+)'", f.read())
    if not m:
        sys.exit("No encuentro SUPA_URL en public/js/config.js; define SUPABASE_URL.")
    return m.group(1).rstrip("/")


def deepseek(key, user_text):
    """-> (content, finish_reason)"""
    body = json.dumps({
        "model": DEEPSEEK_MODEL,
        "thinking": {"type": "disabled"},
        "temperature": 0.1,
        "max_tokens": MAX_TOKENS,
        "response_format": {"type": "json_object"},
        "messages": [{"role": "system", "content": PROMPT}, {"role": "user", "content": user_text}],
    }).encode("utf-8")
    headers = {"Authorization": f"Bearer {key}", "Content-Type": "application/json"}
    for attempt in range(MAX_RETRIES + 1):
        st, res = http("POST", DEEPSEEK_URL, headers, body, timeout=180)
        if st == 200:
            choice = json.loads(res)["choices"][0]
            return choice["message"]["content"], choice.get("finish_reason")
        if st in (0, 429) or st >= 500:
            time.sleep(1.5 * (attempt + 1))
            continue
        raise RuntimeError(f"DeepSeek {st}: {res[:300]!r}")
    raise RuntimeError("DeepSeek no responde (reintentos agotados)")


def parse_json(content):
    s = re.sub(r"^```(?:json)?\s*|\s*```$", "", (content or "").strip(), flags=re.I)
    try:
        return json.loads(s)
    except ValueError:
        a, b = s.find("{"), s.rfind("}")
        if a != -1 and b > a:
            try:
                return json.loads(s[a:b + 1])
            except ValueError:
                pass
    return None


# ── Conversion + validation ───────────────────────────────────────────────────
def clean(v):
    return v.strip() if isinstance(v, str) else ""


def pinyin_fits(w, py):
    """True when the pinyin has one syllable per Han character of the word. Allowed
    exceptions: 儿化 (儿 is written, but its sound joins the previous syllable: 点儿 -> diǎnr)
    and words that mix Latin letters / digits (T恤衫, 1997年, 学生A)."""
    if re.search(r"[A-Za-z0-9]", w):
        return True
    syl = py.split(" ")
    han = len(HAN.findall(w))
    if len(syl) == han:
        return True
    n_er = w.count("儿")
    return n_er > 0 and han - n_er <= len(syl) < han and any(x.endswith("r") for x in syl)


PUNCT_ONLY = re.compile(r"\W+")   # no letters, digits or Han: only punctuation / symbols


def restore_punctuation(sentences, want):
    """DeepSeek sometimes drops a punctuation mark (a ； or ， between clauses). When that is
    the ONLY difference with the source paragraph, put the missing marks back as their own
    tokens, where they belong in the text. Sentences are left exactly as the model made them.
    Returns the marks it restored; anything else that differs is left for the caller to reject."""
    pos, added = 0, []
    for si, sent in enumerate(sentences):
        ti = 0
        while ti < len(sent["tokens"]):
            w = sent["tokens"][ti]["w"]
            if want.startswith(w, pos):
                pos += len(w)
                ti += 1
                continue
            k = next((k for k in range(1, 6)
                      if want.startswith(w, pos + k) and PUNCT_ONLY.fullmatch(want[pos:pos + k])), 0)
            if not k:
                return added
            marks = [{"w": c} for c in want[pos:pos + k]]
            if ti == 0 and si > 0:
                sentences[si - 1]["tokens"].extend(marks)   # a mark between sentences ends the previous one
            else:
                sent["tokens"][ti:ti] = marks
                ti += k
            added += [m["w"] for m in marks]
            pos += k
    tail = want[pos:]
    if tail and sentences and PUNCT_ONLY.fullmatch(tail):
        sentences[-1]["tokens"].extend({"w": c} for c in tail)
        added += list(tail)
    return added


def build_paragraph(model_para, source_para):
    """-> (paragraph dict, notes, bad) or raises ValueError. Checks the words rebuild the
    source. A pinyin that does not fit its word (e.g. 不懂 -> "tīng bù dǒng", the verb of the
    previous token leaking in) is NOT stored; `bad` counts them so the caller can retry."""
    sents = model_para.get("sentences") if isinstance(model_para, dict) else None
    if not isinstance(sents, list) or not sents:
        raise ValueError("sin frases")
    out, flat, notes, bad = [], [], [], 0
    for s in sents:
        toks = [t for t in (s.get("tokens") if isinstance(s, dict) else None) or []
                if isinstance(t, dict) and clean(t.get("zh"))]
        if not toks:
            raise ValueError("frase sin palabras")
        tokens = []
        for t in toks:
            w = re.sub(r"\s+", "", t["zh"])
            flat.append(w)
            tok = {"w": w}
            py = re.sub(r"\s+", " ", clean(t.get("py")))
            if py and HAN.search(w):
                if pinyin_fits(w, py):
                    tok["py"] = py
                else:
                    bad += 1
                    notes.append(f"{w}: «{py}» no encaja con la palabra (no se guarda)")
            if clean(t.get("en")):
                tok["en"] = clean(t["en"])
            if clean(t.get("es")):
                tok["es"] = clean(t["es"])
            tokens.append(tok)
        out.append({"tokens": tokens, "en": clean(s.get("en")), "es": clean(s.get("es"))})
    src = chunks_of(source_para)
    want = re.sub(r"\s+", "", "".join(src))
    added = restore_punctuation(out, want)
    if added:
        notes.append(f"se restauraron signos que DeepSeek omitió: {' '.join(added)}")
        flat = [t["w"] for s in out for t in s["tokens"]]
    got = "".join(flat)
    if got != want:
        k = next((i for i, (x, y) in enumerate(zip(want, got)) if x != y), min(len(want), len(got)))
        raise ValueError(f"las palabras no reproducen el párrafo; difiere en la posición {k}: "
                         f"esperado «{want[max(0, k - 6):k + 8]}», obtenido «{got[max(0, k - 6):k + 8]}»")
    if flat != [re.sub(r"\s+", "", c) for c in src]:
        notes.append("(las palabras no coinciden 1 a 1 con los | del texto)")
    return {"sentences": out}, notes, bad


def convert_paragraph(key, source):
    """-> ((paragraph, notes), None) or (None, reason). One paragraph per call: long
    paragraphs are fine, and a bad reply only affects (and retries) that paragraph. If some
    pinyin does not fit its word the call is repeated; after the retries the best attempt is
    kept, without those pinyin (the reader then falls back to the dictionary pinyin)."""
    reason, best = "", None
    payload = json.dumps({"paragraphs": [source]}, ensure_ascii=False)
    for _ in range(CONTENT_RETRIES + 2):
        try:
            content, finish = deepseek(key, payload)
        except RuntimeError as e:
            reason = str(e)
            continue
        parsed = parse_json(content)
        got = parsed.get("paragraphs") if isinstance(parsed, dict) else None
        if not isinstance(got, list) or not got:
            reason = f"respuesta no válida (finish_reason={finish}): {(content or '')[:160]!r}"
            continue
        try:
            para, notes, bad = build_paragraph(got[0], source)
        except ValueError as e:
            reason = f"{e} (finish_reason={finish}, devolvió {len(got)} párrafos)"
            continue
        if best is None or bad < best[2]:
            best = (para, notes, bad)
        if bad == 0:
            break
    if best:
        return (best[0], best[1]), None
    return None, reason or "no se pudo convertir"

def main():
    ap = argparse.ArgumentParser(description="Rellena texts.content con DeepSeek.")
    ap.add_argument("--ids", help="ids separados por comas (por defecto, todos los que no tienen content)")
    ap.add_argument("--force", action="store_true", help="también los textos que ya tienen content")
    ap.add_argument("--dry-run", action="store_true", help="llama a DeepSeek pero no escribe en la base de datos")
    ap.add_argument("--out", help="carpeta donde guardar el JSON de cada texto (para revisarlo)")
    args = ap.parse_args()

    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    supa = read_supa_url()
    skey = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "").strip()
    dkey = os.environ.get("DEEPSEEK_API_KEY", "").strip()
    if not skey:
        sys.exit("Define SUPABASE_SERVICE_ROLE_KEY (Project Settings > API > service_role).")
    if not dkey:
        sys.exit("Define DEEPSEEK_API_KEY.")
    auth = {"apikey": skey, "Authorization": f"Bearer {skey}"}

    q = "select=id,title,text,content&order=id"
    if args.ids:
        q += "&id=in.(" + ",".join(str(int(x)) for x in args.ids.split(",") if x.strip()) + ")"
    elif not args.force:
        q += "&content=is.null"
    st, body = http("GET", f"{supa}/rest/v1/texts?{q}", auth)
    if st != 200:
        sys.exit(f"No se pudieron leer los textos ({st}): {body[:300]!r}")
    texts = json.loads(body)
    if args.ids and not args.force:
        texts = [t for t in texts if not t.get("content")]
    print(f"{len(texts)} textos{' (dry-run)' if args.dry_run else ''}\n")
    if args.out:
        os.makedirs(args.out, exist_ok=True)

    done = failed = 0
    for t in texts:
        paras = paragraphs_of(t.get("text"))
        if not paras:
            print(f"[{t['id']}] {t['title']}: sin texto, se omite")
            continue
        content, notes_all, error = {"version": 1, "paragraphs": []}, [], None
        with ThreadPoolExecutor(max_workers=WORKERS) as pool:
            results = list(pool.map(lambda para: convert_paragraph(dkey, para), paras))
        for i, (built, err) in enumerate(results):
            if built is None:
                error = f"párrafo {i + 1}: {err}"
                break
            content["paragraphs"].append(built[0])
            notes_all += built[1]
        if error:
            failed += 1
            print(f"[{t['id']}] {t['title']}: ERROR ({error}); no se guarda")
            continue
        n_sent = sum(len(p["sentences"]) for p in content["paragraphs"])
        print(f"[{t['id']}] {t['title']}: {len(content['paragraphs'])} párrafos, {n_sent} frases"
              f"{', ' + str(len(notes_all)) + ' avisos' if notes_all else ''}")
        for n in notes_all[:8]:
            print(f"    ? {n}")
        if args.out:
            with open(os.path.join(args.out, f"{t['id']}.json"), "w", encoding="utf-8") as f:
                json.dump(content, f, ensure_ascii=False, indent=1)
        if args.dry_run:
            done += 1
            continue
        st, res = http("PATCH", f"{supa}/rest/v1/texts?id=eq.{t['id']}",
                       {**auth, "Content-Type": "application/json", "Prefer": "return=minimal"},
                       json.dumps({"content": content}, ensure_ascii=False).encode("utf-8"))
        if st not in (200, 204):
            failed += 1
            print(f"  ! no se pudo guardar ({st}): {res[:200]!r}")
        else:
            done += 1

    print(f"\n{'Generados' if args.dry_run else 'Guardados'}: {done} · errores: {failed}")
    if failed:
        sys.exit(1)


if __name__ == "__main__":
    main()
