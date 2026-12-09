/* ── The dictionary tables the app loads at start-up ──
   One list, used by BOTH sides so they can never drift apart:
   - public/app.js loads these tables (from the saved copy, the deploy snapshot or the API);
   - scripts/build/export-dictionary.mjs writes the same tables as static files on every
     deploy (public/data/<table>.json), the snapshot a first visit starts from.

   `columns` is the select() list; `order` the sort, which must be TOTAL (ties would make the
   paged download skip or repeat rows, and make the snapshot differ from what the API returns).

   If you change a `columns` entry, bump CACHE_VERSION in js/data-cache.js: devices keep a
   copy of these tables and would otherwise keep the old columns.

   This file has no imports and touches no browser API, so Node can import it too. */
export const DICTIONARY_TABLES = {
  chars:          { columns: 'id, char, pinyin, meaning, meaning_es, radical, hsk, stroke, productive, frequency, pos', order: ['id'] },
  words:          { columns: 'id, word, pinyin, meaning, meaning_es, hsk, productive, frequency, stroke, pos, antonym', order: ['id'] },
  radicals:       { columns: 'id, radical, traditional, pinyin, meaning, meaning_es, stroke, productive, frequency', order: ['id'] },
  components:     { columns: 'id, component, pinyin, meaning, meaning_es, stroke, productive, frequency', order: ['id'] },
  component_char: { columns: 'id_component, id_char', order: ['id_component', 'id_char'] },
  pos_tags:       { columns: 'pos, description, description_es', order: ['pos'] },
};
