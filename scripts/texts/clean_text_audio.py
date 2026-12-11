"""
Borra el audio guardado de los textos para poder regenerarlo desde cero.

Qué borra (bucket público `tts` de Supabase Storage):
  - los manifiestos  texts/<id>.json  de todos los textos,
  - los clips  v1/<hash>.mp3  que esos manifiestos usan,
y pone texts.audio_url = null en todos los textos.

Por defecto SOLO MUESTRA lo que haría. Para borrar de verdad hay que añadir --yes.

Solo los textos escriben en este bucket (build_text_audio.py y la función text-audio); el
traductor y las tarjetas únicamente LEEN de v1/ y, si un clip no está, llaman al TTS en
directo sin guardarlo. Por eso vaciar el bucket no afecta a nada más.

Por defecto solo se borran los clips que los manifiestos actuales usan. Los clips de versiones
antiguas de las frases (que ningún manifiesto referencia ya) quedarían huérfanos: con --all-v1
se borra TODO lo que hay en v1/, que es lo que hay que usar para empezar de cero.

Mientras un texto no tenga audio, el lector lo habla con la API de TTS en directo (funciona,
pero cuesta más y es más lento). Por eso conviene ejecutar build_text_audio.py justo después.

Requisitos: Python 3 (solo biblioteca estándar).

Uso (PowerShell):
    $env:SUPABASE_SERVICE_ROLE_KEY = "<service_role key>"
    python scripts/texts/clean_text_audio.py                 # solo muestra el plan
    python scripts/texts/clean_text_audio.py --yes           # borra manifiestos y los clips que usan
    python scripts/texts/clean_text_audio.py --yes --all-v1  # empezar de cero: vacía texts/ y v1/
    python scripts/texts/build_text_audio.py                 # y regenera todo
"""

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PAGE = 1000
DELETE_BATCH = 100


def http(method, url, headers=None, body=None, timeout=60):
    req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def read_supa_url():
    url = os.environ.get("SUPABASE_URL")
    if url:
        return url.rstrip("/")
    with open(os.path.join(ROOT, "public", "js", "config.js"), encoding="utf-8") as f:
        m = re.search(r"SUPA_URL\s*=\s*'([^']+)'", f.read())
    if not m:
        sys.exit("No encuentro SUPA_URL en public/js/config.js; define SUPABASE_URL.")
    return m.group(1).rstrip("/")


def list_objects(supa, auth, prefix):
    """-> [(path, size)] of every file under `prefix` in the tts bucket."""
    out, offset = [], 0
    while True:
        body = json.dumps({"prefix": prefix, "limit": PAGE, "offset": offset,
                           "sortBy": {"column": "name", "order": "asc"}}).encode("utf-8")
        st, res = http("POST", f"{supa}/storage/v1/object/list/tts",
                       {**auth, "Content-Type": "application/json"}, body)
        if st != 200:
            sys.exit(f"No se pudo listar '{prefix}' ({st}): {res[:300]!r}")
        items = json.loads(res)
        out += [(f"{prefix}/{it['name']}", ((it.get("metadata") or {}).get("size") or 0))
                for it in items if it.get("id")]   # folders have no id
        if len(items) < PAGE:
            return out
        offset += PAGE


def clips_of_manifest(manifest):
    return {ln["path"] for ln in manifest.get("lines", []) if isinstance(ln, dict) and ln.get("path")}


def main():
    ap = argparse.ArgumentParser(description="Borra el audio guardado de los textos.")
    ap.add_argument("--yes", action="store_true", help="borra de verdad (sin esto solo muestra el plan)")
    ap.add_argument("--all-v1", action="store_true", help="borra también los clips v1/ que no usa ningún texto")
    args = ap.parse_args()

    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    supa = read_supa_url()
    key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "").strip()
    if not key:
        sys.exit("Define SUPABASE_SERVICE_ROLE_KEY (Project Settings > API > service_role).")
    auth = {"apikey": key, "Authorization": f"Bearer {key}"}
    public = f"{supa}/storage/v1/object/public/tts/"

    manifests = list_objects(supa, auth, "texts")
    manifests = [(p, s) for p, s in manifests if p.endswith(".json")]
    print(f"Manifiestos de textos: {len(manifests)}")

    used = set()
    for path, _ in manifests:
        st, res = http("GET", public + path, timeout=30)
        try:
            used |= clips_of_manifest(json.loads(res)) if st == 200 else set()
        except ValueError:
            print(f"  ! {path}: manifiesto ilegible, se borra pero no se sabe qué clips usaba")
    v1 = dict(list_objects(supa, auth, "v1"))
    print(f"Clips en v1/: {len(v1)} ({sum(v1.values()) / 1e6:.1f} MB)")
    print(f"Clips usados por los manifiestos: {len(used)}"
          f" ({sum(v1.get(p, 0) for p in used) / 1e6:.1f} MB, {len([p for p in used if p not in v1])} ya no existen)")

    clips = sorted(v1) if args.all_v1 else sorted(p for p in used if p in v1)
    targets = [p for p, _ in manifests] + clips
    print(f"\nSe borrarían: {len(manifests)} manifiestos + {len(clips)} clips"
          f"{' (TODO v1/)' if args.all_v1 else ''}, y audio_url = null en los textos.")
    if not args.yes:
        print("\nEs solo el plan: no se ha borrado nada. Añade --yes para borrar.")
        return

    failed = 0
    for i in range(0, len(targets), DELETE_BATCH):
        batch = targets[i:i + DELETE_BATCH]
        st, res = http("DELETE", f"{supa}/storage/v1/object/tts",
                       {**auth, "Content-Type": "application/json"},
                       json.dumps({"prefixes": batch}).encode("utf-8"))
        if st != 200:
            failed += len(batch)
            print(f"  ! lote {i // DELETE_BATCH + 1}: {st} {res[:200]!r}")
    st, res = http("PATCH", f"{supa}/rest/v1/texts?audio_url=not.is.null",
                   {**auth, "Content-Type": "application/json", "Prefer": "return=minimal"},
                   json.dumps({"audio_url": None}).encode("utf-8"))
    if st not in (200, 204):
        failed += 1
        print(f"  ! no se pudo poner audio_url a null ({st}): {res[:200]!r}")
    print(f"\nBorrados: {len(targets) - failed} · errores: {failed}")
    print("Ahora ejecuta: python scripts/texts/build_text_audio.py")
    if failed:
        sys.exit(1)


if __name__ == "__main__":
    main()
