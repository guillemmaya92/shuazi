import { t, localizeRow } from './i18n.js';
import { state } from './state.js';
import { supa, hskLabel, SUPA_URL } from './config.js';
import { freshAccessToken } from './add-word.js';
import { getAdminDelete } from './texts.js';
import { invalidateDictionaryCache } from './data-cache.js';

/* ── Admin: edit dictionary text from the detail modals ──
   Shown only while signed in as admin AND the Admin switch (Settings) is on. The text
   itself becomes tappable (dotted underline) and opens an inline editor.
   - `meaning` is language-aware: it writes `meaning` (English) or `meaning_es` (Spanish)
     depending on the active language.
   - Any other field (`phrase`, `pinyin`…) is written as is.
   Writes are protected in the database by the "admin update" policies
   (the "admin update" policies in supabase/schema/tables/), not by this UI. */

// Where each table's rows live in memory, so the edit shows up everywhere without a reload.
const COLLECTION = {
  chars: () => state.CHARACTERS,
  words: () => state.WORDS,
  radicals: () => state.RADICALS,
  components: () => state.COMPONENTS,
  phrases: () => Object.values(state.phrasesByWord || {}).flat(),
};

export const adminEditOn = () => !!(state.supaUser && state.isAdmin && getAdminDelete());

// Writes the new text into the row(s) held in memory.
function applyLocal(table, row, field, value, es) {
  // The dictionary tables are kept on the device (data-cache.js): forget that copy, so the next
  // launch does not bring the old text back. Phrases are not cached.
  if (table !== 'phrases') invalidateDictionaryCache();
  const targets = new Set([row]);
  for (const r of COLLECTION[table]?.() || []) if (r && r.id === row.id) targets.add(r);
  for (const r of targets) {
    if (field !== 'meaning') { r[field] = value; continue; }
    if (es) r.meaning_es = value; else r.__meaning = value;
    localizeRow(r, ['meaning']);
  }
}

/**
 * Makes an element tappable and opens the inline editor on tap.
 * @param el     element that shows the text
 * @param table  'chars' | 'words' | 'radicals' | 'components' | 'phrases'
 * @param row    the row object (needs `id`)
 * @param field  'meaning' (default, language-aware) or a plain column such as 'phrase' / 'pinyin'
 */
export function enableFieldEdit(el, { table, row, field = 'meaning', remote = null, onSaved = null }) {
  if (!el || !row || row.id == null || !adminEditOn()) return;
  // No icon: the text itself is the tap target (dotted underline hints it).
  el.classList.add('meaning-editable');
  el.setAttribute('role', 'button');
  el.tabIndex = 0;
  el.title = t('adminEdit.edit');
  const open = e => {
    e.stopPropagation();
    if (el.classList.contains('meaning-editing')) return;
    openEditor(el, table, row, field, remote, onSaved);
  };
  el.addEventListener('click', open);
  el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(e); } });
}

/**
 * Phrase hanzi editor (admin mode). Saving calls the `edit-phrase` Edge Function, which
 * regenerates pinyin + EN/ES translations with DeepSeek and updates the row.
 * @param onSaved  called with the updated row so the card can repaint pinyin / meaning
 */
export function enablePhraseEdit(el, { row, onSaved }) {
  enableFieldEdit(el, {
    table: 'phrases', row, field: 'phrase',
    remote: async (value, setStatus) => {
      setStatus(t('adminEdit.generating'));
      const token = await freshAccessToken();
      if (!token) throw new Error(t('texts.needLogin'));
      const resp = await fetch(`${SUPA_URL}/functions/v1/edit-phrase`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: row.id, phrase: value }),
      });
      const out = await resp.json().catch(() => null);
      if (!resp.ok || out?.status !== 'updated') {
        console.error('edit-phrase failed:', resp.status, out);
        const why = out?.error ? `${out.error}${out.detail ? `: ${out.detail}` : ''}` : `HTTP ${resp.status}`;
        throw new Error(`${t('adminEdit.error')} (${why})`);
      }
      return out.phrase;
    },
    onSaved,
  });
}

export const enableMeaningEdit = (el, opts) => enableFieldEdit(el, { ...opts, field: 'meaning' });

/**
 * Makes an HSK-level pill tappable (admin mode): it opens a 1–7 selector.
 * @param pill     the `.hsk-pill` element
 * @param table    'chars' | 'words'
 * @param row      the row object (needs `id`)
 * @param onSaved  called after the change (to repaint the Groups grid)
 */
export function enableHskEdit(pill, { table, row, onSaved }) {
  if (!pill || !row || row.id == null || !adminEditOn()) return;
  pill.classList.add('meaning-editable');
  pill.setAttribute('role', 'button');
  pill.tabIndex = 0;
  pill.title = t('adminEdit.edit');
  const open = e => {
    e.stopPropagation();
    if (pill.classList.contains('meaning-editing')) return;
    openHskEditor(pill, table, row, onSaved);
  };
  pill.addEventListener('click', open);
  pill.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(e); } });
}

function openHskEditor(pill, table, row, onSaved) {
  const box = document.createElement('div');
  box.className = 'meaning-editor';
  box.innerHTML = `
    <select aria-label="HSK">${[1, 2, 3, 4, 5, 6, 7].map(n =>
      `<option value="${n}"${n === row.hsk ? ' selected' : ''}>${hskLabel(n)}</option>`).join('')}</select>
    <div class="meaning-editor-msg" role="status" aria-live="polite"></div>
    <div class="meaning-editor-actions">
      <button type="button" class="me-save">${t('adminEdit.save')}</button>
      <button type="button" class="me-cancel">${t('common.cancel')}</button>
    </div>`;
  const sel = box.querySelector('select');
  const msg = box.querySelector('.meaning-editor-msg');
  const save = box.querySelector('.me-save');
  const cancel = box.querySelector('.me-cancel');

  const close = () => { box.remove(); pill.style.display = ''; pill.classList.remove('meaning-editing'); };
  pill.classList.add('meaning-editing');
  pill.style.display = 'none';
  pill.after(box);
  sel.focus();

  box.addEventListener('click', e => e.stopPropagation());
  cancel.onclick = close;
  sel.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });

  save.onclick = async () => {
    const hsk = Number(sel.value);
    if (hsk === row.hsk) { close(); return; }
    save.disabled = cancel.disabled = sel.disabled = true;
    msg.textContent = '…';
    const { data, error } = await supa.from(table).update({ hsk }).eq('id', row.id).select('id');
    if (error || !data?.length) {
      console.error('hsk update failed:', error || 'no rows updated');
      msg.textContent = error ? `${t('adminEdit.error')} (${error.message})` : t('adminEdit.noPerm');
      msg.style.color = '#c04050';
      save.disabled = cancel.disabled = sel.disabled = false;
      return;
    }
    const targets = new Set([row]);
    for (const r of COLLECTION[table]?.() || []) if (r && r.id === row.id) targets.add(r);
    for (const r of targets) r.hsk = hsk;
    invalidateDictionaryCache();   // the saved copy still has the old level
    pill.textContent = hskLabel(hsk);
    pill.className = pill.className.replace(/\bhsk-\d\b/g, '').trim() + ` hsk-${hsk}`;
    close();
    onSaved?.(hsk);
  };
}

function openEditor(valEl, table, row, logicalField, remote = null, onSaved = null) {
  const isMeaning = logicalField === 'meaning';
  const es = isMeaning && state.lang === 'es';
  const column = isMeaning ? (es ? 'meaning_es' : 'meaning') : logicalField;
  const current = isMeaning
    ? (es ? (row.meaning_es ?? '') : (row.__meaning ?? row.meaning ?? ''))
    : (row[logicalField] ?? '');
  const tag = isMeaning ? (es ? 'ES' : 'EN') : logicalField;

  const box = document.createElement('div');
  box.className = 'meaning-editor';
  box.innerHTML = `
    <textarea rows="${isMeaning ? 3 : 2}" spellcheck="false" aria-label="${column}"></textarea>
    <div class="meaning-editor-msg" role="status" aria-live="polite"></div>
    <div class="meaning-editor-actions">
      <button type="button" class="me-save">${t('adminEdit.save')} (${tag})</button>
      <button type="button" class="me-cancel">${t('common.cancel')}</button>
    </div>`;
  const ta = box.querySelector('textarea');
  const msg = box.querySelector('.meaning-editor-msg');
  const save = box.querySelector('.me-save');
  const cancel = box.querySelector('.me-cancel');
  ta.value = current;

  const close = () => { box.remove(); valEl.style.display = ''; valEl.classList.remove('meaning-editing'); };
  valEl.classList.add('meaning-editing');
  valEl.style.display = 'none';
  valEl.after(box);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);

  // Taps inside the editor must not reach the row/accordion/modal handlers behind it.
  box.addEventListener('click', e => e.stopPropagation());
  cancel.onclick = close;
  ta.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); }
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) save.click();
  });

  save.onclick = async () => {
    const value = ta.value.trim();
    if (!value) { msg.textContent = t('adminEdit.empty'); return; }
    if (value === current) { close(); return; }
    save.disabled = cancel.disabled = ta.disabled = true;
    msg.textContent = '…';

    // Remote save (phrase hanzi): an Edge Function regenerates pinyin + translations.
    if (remote) {
      try {
        const updated = await remote(value, text => { msg.textContent = text; });
        for (const r of [row, ...(COLLECTION[table]?.() || []).filter(x => x && x.id === row.id)]) {
          r.phrase = updated.phrase;
          r.pinyin = updated.pinyin;
          r.meaning_es = updated.meaning_es;
          r.__meaning = updated.meaning;
          localizeRow(r, ['meaning']);
        }
        valEl.textContent = row.phrase;
        valEl.parentElement?.querySelector('[data-phrase]')?.setAttribute('data-phrase', row.phrase);
        close();
        onSaved?.(row);
      } catch (e) {
        msg.textContent = e.message;
        msg.style.color = '#c04050';
        save.disabled = cancel.disabled = ta.disabled = false;
      }
      return;
    }

    // select('id') returns the updated rows: an empty list means RLS let nothing through
    // (not an admin in the database, or the policy is missing) — PostgREST answers 2xx anyway.
    const { data, error } = await supa.from(table).update({ [column]: value }).eq('id', row.id).select('id');
    if (error || !data?.length) {
      console.error('admin edit failed:', error || 'no rows updated');
      msg.textContent = error ? `${t('adminEdit.error')} (${error.message})` : t('adminEdit.noPerm');
      msg.style.color = '#c04050';
      save.disabled = cancel.disabled = ta.disabled = false;
      return;
    }
    applyLocal(table, row, logicalField, value, es);
    valEl.textContent = isMeaning ? row.meaning : value;
    // The listen button of a phrase card reads its text from data-phrase.
    if (logicalField === 'phrase') {
      valEl.parentElement?.querySelector('[data-phrase]')?.setAttribute('data-phrase', value);
    }
    close();
  };
}
