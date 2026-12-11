#!/usr/bin/env python3
"""
Rebuild supabase/data/ from the live database: one JSON file per content table.

    supabase/data/<table>.json     a JSON array, ONE ROW PER LINE, ordered by primary key
                                   (so a git diff only shows the rows that really changed)

Only the dictionary / content tables are exported. User data (profiles, auth_events, *_progress,
user_settings, chats, reviews) is deliberately NOT here: it holds emails, IPs and private chats,
and anything committed to git can never be removed from its history.

The new copy is built in a temporary folder first; supabase/data/ is only replaced once every
table was read and its row count checked, so a failed run never leaves you without data.

Uses the same scripts/.env as pull_schema.py (SUPABASE_ACCESS_TOKEN):

    python scripts/db/pull_data.py
    python scripts/db/pull_data.py --tables words chars     # only these (others stay as they are)
"""

import argparse
import json
import os
import shutil
import sys

# Reuses the .env loading and the SQL-over-HTTP helper of the schema script.
from pull_schema import ROOT, TOKEN, query

DATA_DIR = os.path.join(ROOT, 'supabase', 'data')
TMP_DIR = os.path.join(ROOT, 'supabase', '.data_new')

PAGE = 2000

# table -> primary key (the sort must be TOTAL, or paging would skip / repeat rows)
TABLES = {
    'chars':          ['id'],
    'words':          ['id'],
    'radicals':       ['id'],
    'components':     ['id'],
    'phrases':        ['id'],
    'slang':          ['id'],
    'pos_tags':       ['pos'],
    'texts':          ['id'],
    'char_word':      ['id_char', 'id_word'],
    'word_phrase':    ['id_word', 'id_phrase'],
    'component_char': ['id_component', 'id_char'],
}


def fetch_table(table, pk):
    expected = query(f'select count(*)::int as n from public.{table}')[0]['n']
    order = ', '.join(pk)
    rows = []
    while len(rows) < expected:
        page = query(f'select * from public.{table} order by {order} limit {PAGE} offset {len(rows)}')
        if not page:
            break
        rows.extend(page)
    if len(rows) != expected:
        sys.exit(f'{table}: got {len(rows)} rows, expected {expected}. Nothing was changed.')
    return rows


def write_table(folder, table, rows):
    path = os.path.join(folder, f'{table}.json')
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        f.write('[\n')
        f.write(',\n'.join(json.dumps(r, ensure_ascii=False, separators=(',', ':')) for r in rows))
        f.write('\n]\n')
    return os.path.getsize(path)


def main():
    ap = argparse.ArgumentParser(description='Export the content tables to supabase/data/')
    ap.add_argument('--tables', nargs='+', choices=sorted(TABLES), help='only these tables')
    args = ap.parse_args()

    if not TOKEN:
        sys.exit('Missing SUPABASE_ACCESS_TOKEN: put it in scripts/.env '
                 '(create one at https://supabase.com/dashboard/account/tokens).')

    wanted = args.tables or list(TABLES)
    shutil.rmtree(TMP_DIR, ignore_errors=True)
    os.makedirs(TMP_DIR)
    try:
        for table in wanted:
            rows = fetch_table(table, TABLES[table])
            size = write_table(TMP_DIR, table, rows)
            print(f'  {table:<15} {len(rows):>7} rows  {size / 1024:>8.0f} KB')
    except BaseException:
        shutil.rmtree(TMP_DIR, ignore_errors=True)
        raise

    # Everything was read and checked: swap. With --tables, keep the files that were not asked for.
    if args.tables and os.path.isdir(DATA_DIR):
        for table in wanted:
            os.replace(os.path.join(TMP_DIR, f'{table}.json'), os.path.join(DATA_DIR, f'{table}.json'))
        shutil.rmtree(TMP_DIR, ignore_errors=True)
    else:
        shutil.rmtree(DATA_DIR, ignore_errors=True)
        os.rename(TMP_DIR, DATA_DIR)

    print(f'Done: {len(wanted)} tables -> {os.path.relpath(DATA_DIR, ROOT)}')


if __name__ == '__main__':
    main()
