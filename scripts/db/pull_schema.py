#!/usr/bin/env python3
"""
Rebuild supabase/schema/ from the live database.

Deletes the current supabase/schema/ folder and writes a fresh copy, one file per object:

    supabase/schema/
      extensions.sql
      tables/<table>.sql       columns, constraints, indexes, RLS + policies
      functions/<function>.sql
      triggers/<trigger>.sql
      views/<view>.sql
      storage/<bucket>.sql     bucket + its policies on storage.objects

The new copy is built in a temporary folder first; the old one is only replaced once
everything was read successfully, so a failed run never leaves you without a schema.

Needs a Supabase personal access token (NOT the anon/service key):
    https://supabase.com/dashboard/account/tokens

    Put it in scripts/.env (gitignored):
        SUPABASE_ACCESS_TOKEN=sbp_...
    then run:  python scripts/db/pull_schema.py
    (a SUPABASE_ACCESS_TOKEN environment variable also works and takes priority).

Optional: SUPABASE_PROJECT_REF (defaults to this project's ref).
"""

import os
import re
import shutil
import sys

import requests

def load_env(path):
    """Load KEY=VALUE lines from a .env file into os.environ (real env vars win)."""
    if not os.path.isfile(path):
        return
    with open(path, encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith('#') or '=' not in line:
                continue
            key, value = line.split('=', 1)
            os.environ.setdefault(key.strip(), value.strip().strip('"\''))


load_env(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), '.env'))

PROJECT_REF = os.environ.get('SUPABASE_PROJECT_REF') or 'coysmojauucqgdhhxyrz'
TOKEN = os.environ.get('SUPABASE_ACCESS_TOKEN')

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
SCHEMA_DIR = os.path.join(ROOT, 'supabase', 'schema')
TMP_DIR = os.path.join(ROOT, 'supabase', '.schema_new')

# Extensions every Supabase project already has.
DEFAULT_EXTENSIONS = {'plpgsql', 'pg_stat_statements', 'supabase_vault'}


def query(sql):
    """Run a read-only SQL query through the Supabase Management API."""
    r = requests.post(
        f'https://api.supabase.com/v1/projects/{PROJECT_REF}/database/query',
        headers={
            'Authorization': f'Bearer {TOKEN}',
            'Content-Type': 'application/json',
            'User-Agent': 'shuazi-schema-pull/1.0',
        },
        json={'query': sql},
        timeout=60,
    )
    if r.status_code >= 400:
        sys.exit(f'Supabase API error {r.status_code}: {r.text[:500]}')
    return r.json()


def write(rel_path, text):
    path = os.path.join(TMP_DIR, *rel_path.split('/'))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        f.write(text.rstrip('\n') + '\n')


# Names that must be double-quoted in the generated DDL.
RESERVED = {'char', 'position', 'user', 'order', 'group', 'table', 'column'}


def q_ident(name):
    return name if re.fullmatch(r'[a-z_][a-z0-9_]*', name) and name not in RESERVED else f'"{name}"'


# ── Queries ────────────────────────────────────────────────────────────────────

SQL_EXTENSIONS = "select extname from pg_extension order by 1"

SQL_TABLES = """
select c.relname as name, c.relrowsecurity as rls, c.relforcerowsecurity as force_rls
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind in ('r', 'p') order by 1
"""

SQL_COLUMNS = """
select c.relname as tbl, a.attname as name, format_type(a.atttypid, a.atttypmod) as type,
       a.attidentity as identity, a.attgenerated as generated,
       pg_get_expr(d.adbin, d.adrelid) as def, a.attnotnull as not_null
from pg_attribute a
join pg_class c on c.oid = a.attrelid
join pg_namespace n on n.oid = c.relnamespace
left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
where n.nspname = 'public' and c.relkind in ('r', 'p') and a.attnum > 0 and not a.attisdropped
order by c.relname, a.attnum
"""

SQL_CONSTRAINTS = """
select c.relname as tbl, k.conname as name, k.contype as type, pg_get_constraintdef(k.oid) as def
from pg_constraint k
join pg_class c on c.oid = k.conrelid
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind in ('r', 'p')
order by c.relname, (k.contype <> 'p'), (k.contype <> 'u'), (k.contype <> 'c'), k.conname
"""

SQL_INDEXES = """
select i.tablename as tbl, i.indexname as name, i.indexdef as def
from pg_indexes i
where i.schemaname = 'public'
  and not exists (select 1 from pg_constraint k
                  where k.conname = i.indexname and k.connamespace = 'public'::regnamespace)
order by i.tablename, i.indexname
"""

SQL_POLICIES = """
select schemaname as schema, tablename as tbl, policyname as name, permissive, cmd, roles::text[] as roles,
       qual, with_check
from pg_policies where schemaname in ('public', 'storage') order by schemaname, tablename, policyname
"""

# Only functions living in public (Supabase's own schemas are not ours to version).
SQL_FUNCTIONS = """
select p.proname as name, pg_get_functiondef(p.oid) as def
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.prokind in ('f', 'p') order by 1, p.oid
"""

# Triggers on public tables, plus triggers anywhere (e.g. auth.users) that call one of our functions.
SQL_TRIGGERS = """
select t.tgname as name, pg_get_triggerdef(t.oid) as def
from pg_trigger t
join pg_proc p on p.oid = t.tgfoid
join pg_class c on c.oid = t.tgrelid
join pg_namespace cn on cn.oid = c.relnamespace
where not t.tgisinternal and (p.pronamespace = 'public'::regnamespace or cn.nspname = 'public')
order by 1
"""

SQL_VIEWS = """
select viewname as name, definition as def from pg_views where schemaname = 'public' order by 1
"""

SQL_BUCKETS = """
select id, name, public, file_size_limit, allowed_mime_types from storage.buckets order by id
"""


# ── Builders ───────────────────────────────────────────────────────────────────

def qualify_refs(defn):
    """`REFERENCES profiles(id)` -> `REFERENCES public.profiles(id)` (leave schema-qualified ones)."""
    return re.sub(r'REFERENCES (?![\w"]+\.)', 'REFERENCES public.', defn)


def policy_sql(p):
    roles = ', '.join(p['roles'])
    out = (f'create policy "{p["name"]}" on {p["schema"]}.{p["tbl"]}\n'
           f'  as {p["permissive"].lower()} for {p["cmd"].lower()} to {roles}')
    if p['qual']:
        out += f'\n  using ({p["qual"]})'
    if p['with_check']:
        out += f'\n  with check ({p["with_check"]})'
    return out + ';'


def build_tables(tables, columns, constraints, indexes, policies):
    for t in tables:
        name = t['name']
        lines = []
        for c in (c for c in columns if c['tbl'] == name):
            col = f'  {q_ident(c["name"])} {c["type"]}'
            if c['identity'] == 'a':
                col += ' generated always as identity'
            elif c['identity'] == 'd':
                col += ' generated by default as identity'
            elif c['generated'] == 's':
                col += f' generated always as ({c["def"]}) stored'
            elif c['def']:
                col += f' default {c["def"]}'
            if c['not_null']:
                col += ' not null'
            lines.append(col)
        for k in (k for k in constraints if k['tbl'] == name):
            lines.append(f'  constraint {k["name"]} {qualify_refs(k["def"])}')

        parts = [f'create table if not exists public.{q_ident(name)} (\n' + ',\n'.join(lines) + '\n);']

        idx = [re.sub(r'^CREATE (UNIQUE )?INDEX ', lambda m: f'CREATE {m.group(1) or ""}INDEX IF NOT EXISTS ', i['def']) + ';'
               for i in indexes if i['tbl'] == name]
        if idx:
            parts.append('\n'.join(idx))
        if t['rls']:
            parts.append(f'alter table public.{q_ident(name)} enable row level security;')
            if t['force_rls']:
                parts.append(f'alter table public.{q_ident(name)} force row level security;')
        pols = [policy_sql(p) for p in policies if p['schema'] == 'public' and p['tbl'] == name]
        if pols:
            parts.append('\n\n'.join(pols))
        write(f'tables/{name}.sql', '\n\n'.join(parts))


def build_functions(functions):
    seen = {}
    for f in functions:
        # Overloads share a name: suffix the later ones so no file is overwritten.
        n = seen.get(f['name'], 0)
        seen[f['name']] = n + 1
        fname = f['name'] if n == 0 else f'{f["name"]}_{n + 1}'
        body = f['def'].replace('\r\n', '\n').rstrip()
        write(f'functions/{fname}.sql', body + ';')


def build_storage(buckets, policies):
    for b in buckets:
        mimes = b['allowed_mime_types']
        mime_sql = 'array[' + ', '.join(f"'{m}'" for m in mimes) + ']' if mimes else 'null'
        limit = b['file_size_limit'] if b['file_size_limit'] is not None else 'null'
        write(f'storage/{b["id"]}_bucket.sql',
              'insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)\n'
              f"values ('{b['id']}', '{b['name']}', {str(bool(b['public'])).lower()}, {limit}, {mime_sql})\n"
              'on conflict (id) do nothing;')
    pols = [policy_sql(p) for p in policies if p['schema'] == 'storage']
    if pols:
        write('storage/policies.sql', '\n\n'.join(pols))


def main():
    if not TOKEN:
        sys.exit('Missing SUPABASE_ACCESS_TOKEN: put it in scripts/.env '
                 '(create one at https://supabase.com/dashboard/account/tokens).')

    print(f'Reading schema of project {PROJECT_REF}...')
    tables = query(SQL_TABLES)
    if not tables:
        sys.exit('No tables found in public: aborting, the current schema folder is untouched.')
    columns = query(SQL_COLUMNS)
    constraints = query(SQL_CONSTRAINTS)
    indexes = query(SQL_INDEXES)
    policies = query(SQL_POLICIES)
    functions = query(SQL_FUNCTIONS)
    triggers = query(SQL_TRIGGERS)
    views = query(SQL_VIEWS)
    buckets = query(SQL_BUCKETS)
    exts = [e['extname'] for e in query(SQL_EXTENSIONS) if e['extname'] not in DEFAULT_EXTENSIONS]

    shutil.rmtree(TMP_DIR, ignore_errors=True)
    os.makedirs(TMP_DIR)
    try:
        if exts:
            write('extensions.sql', '\n'.join(f'create extension if not exists "{e}";' for e in exts))
        build_tables(tables, columns, constraints, indexes, policies)
        build_functions(functions)
        for t in triggers:
            write(f'triggers/{t["name"]}.sql', t['def'] + ';')
        for v in views:
            write(f'views/{v["name"]}.sql',
                  f'create or replace view public.{v["name"]} as\n{v["def"].strip()}')
        build_storage(buckets, policies)
    except Exception:
        shutil.rmtree(TMP_DIR, ignore_errors=True)
        raise

    # Everything was read and written: now swap the folders.
    shutil.rmtree(SCHEMA_DIR, ignore_errors=True)
    os.rename(TMP_DIR, SCHEMA_DIR)

    print(f'Done: {len(tables)} tables, {len(functions)} functions, {len(triggers)} triggers, '
          f'{len(views)} views, {len(buckets)} buckets -> {os.path.relpath(SCHEMA_DIR, ROOT)}')


if __name__ == '__main__':
    main()
