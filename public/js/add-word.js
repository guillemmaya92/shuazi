import { t, applyStaticTranslations, localizeRow, LANG_FIELDS } from './i18n.js';
import { state } from './state.js';
import { SUPA_URL, hskLabel, supa } from './config.js';
import { invalidateDictionaryCache } from './data-cache.js';

/* ── GROUPS: add a word to the dictionary (admins only) ──
   The "+" button of the Groups screen opens this modal: hanzi + HSK level. "Process"
   calls the `add-word` Edge Function, which rejects words that already exist, asks
   DeepSeek for the missing data and writes chars / component_char / words /
   char_word / phrases / word_phrase in one transaction (admin_add_word). */

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const HAN_ONLY = /^\p{Script=Han}{1,8}$/u;

const INPUT_CSS = 'width:100%;box-sizing:border-box;background:var(--bg);border:1px solid var(--bdr);border-radius:12px;padding:10px 12px;font:inherit;font-size:.82rem;color:var(--txt);outline:none';
const LABEL_CSS = 'display:flex;flex-direction:column;gap:5px;font-size:.68rem;font-weight:600;color:var(--muted)';
const PRIMARY_CSS = 'padding:12px;border-radius:12px;background:var(--blue);border:1px solid var(--blue);color:#fff;font-size:.82rem;font-weight:700;cursor:pointer';
const SECONDARY_CSS = 'padding:12px;border-radius:12px;background:var(--surf);border:1px solid var(--bdr);color:var(--muted);font-size:.82rem;font-weight:600;cursor:pointer';

let onCreated = () => {};
let built = false;
let els = {};
let busy = false;

function build() {
  if (built) return;
  built = true;
  const levels = [1, 2, 3, 4, 5, 6, 7].map(n => `<option value="${n}">${esc(hskLabel(n))}</option>`).join('');
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  wrap.id = 'addword-backdrop';
  wrap.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="awHead" style="gap:12px">
      <div class="modal-handle"></div>
      <div id="awHead" data-i18n="addWord.title" style="font-size:.95rem;font-weight:700;color:var(--txt);text-align:center">${esc(t('addWord.title'))}</div>
      <label style="${LABEL_CSS}"><span data-i18n="addWord.fWord">${esc(t('addWord.fWord'))}</span>
        <input id="awWord" type="text" style="${INPUT_CSS}" autocomplete="off" lang="zh" maxlength="8" placeholder="学习">
      </label>
      <label style="${LABEL_CSS}"><span data-i18n="texts.fHsk">${esc(t('texts.fHsk'))}</span>
        <select id="awHsk" style="${INPUT_CSS}">${levels}</select>
      </label>
      <div id="awMsg" role="status" aria-live="polite" style="font-size:.72rem;text-align:center;min-height:.9rem;line-height:1.4"></div>
      <div style="display:flex;flex-direction:column;gap:8px">
        <button id="awProcess" type="button" data-i18n="addWord.process" style="${PRIMARY_CSS}">${esc(t('addWord.process'))}</button>
        <button id="awCancel" type="button" data-i18n="common.cancel" style="${SECONDARY_CSS}">${esc(t('common.cancel'))}</button>
      </div>
    </div>`;
  document.body.appendChild(wrap);

  els = {
    backdrop: wrap,
    word: wrap.querySelector('#awWord'),
    hsk: wrap.querySelector('#awHsk'),
    msg: wrap.querySelector('#awMsg'),
    process: wrap.querySelector('#awProcess'),
    cancel: wrap.querySelector('#awCancel'),
  };
  els.cancel.onclick = close;
  els.process.onclick = processWord;
  wrap.addEventListener('click', e => { if (e.target === wrap && !busy) close(); });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && wrap.classList.contains('open') && !busy) close();
  });
  els.word.addEventListener('keydown', e => { if (e.key === 'Enter' && !busy) processWord(); });
}

function setMsg(text, kind) {
  els.msg.textContent = text || '';
  els.msg.style.color = kind === 'ok' ? 'var(--green)' : kind === 'err' ? '#c04050' : 'var(--faint)';
}

function setBusy(on) {
  busy = on;
  [els.process, els.word, els.hsk].forEach(el => { el.disabled = on; });
  els.process.style.opacity = on ? '.6' : '';
}

function open() {
  build();
  applyStaticTranslations(els.backdrop);
  [...els.hsk.options].forEach(o => { o.textContent = hskLabel(Number(o.value)); });
  els.word.value = '';
  els.hsk.value = '1';
  setMsg('');
  setBusy(false);
  els.backdrop.classList.add('open');
  setTimeout(() => els.word.focus(), 50);
}

function close() {
  els.backdrop.classList.remove('open');
}

// Same refresh logic as text-create: getSession() can return an expired token.
export async function freshAccessToken() {
  let { data: { session } } = await supa.auth.getSession();
  if (!session) return null;
  if ((session.expires_at ?? 0) * 1000 - Date.now() < 60_000) {
    const { data, error } = await supa.auth.refreshSession();
    if (error || !data?.session) return null;
    session = data.session;
  }
  return session.access_token;
}

// Put the new rows in memory so Groups shows them without reloading the page.
function addToState(out) {
  const w = out.word;
  if (w && !(state.WORDS || []).some(x => x.id === w.id)) {
    (state.WORDS ||= []).push(localizeRow({ ...w }, LANG_FIELDS.words));
  }
  for (const c of out.chars || []) {
    if ((state.CHARACTERS || []).some(x => x.id === c.id)) continue;
    const { components, ...row } = c;
    const loc = localizeRow(row, LANG_FIELDS.chars);
    (state.CHARACTERS ||= []).push(loc);
    if (state.charById) state.charById[loc.id] = loc;
    state.charsByComponent ||= {};
    for (const idComp of components || []) {
      (state.charsByComponent[idComp] ||= new Set()).add(loc.id);
    }
  }
}

/* ── Delete a word (admins only) ──
   The red button at the bottom of a word's modal. It asks the database what would go
   (admin_delete_word with p_dry_run), shows it for confirmation, and only then deletes: the
   word, its phrases that nobody else has, and the characters no other word uses any more.
   The database function does it all in one transaction and re-checks is_admin(). */

// Takes the deleted rows out of the in-memory data, so Groups, the study deck and the open
// modals stop showing them without a reload.
function removeFromState(out) {
  const w = out.word;
  const goneIds = new Set((out.deleted_chars || []).map(c => c.id));
  const goneChars = new Set((out.deleted_chars || []).map(c => c.char));

  // New arrays (not in place): code that caches lookups by array identity rebuilds them.
  state.WORDS = (state.WORDS || []).filter(x => x.id !== w.id);
  state.CHARACTERS = (state.CHARACTERS || []).filter(c => !goneIds.has(c.id));
  for (const id of goneIds) delete state.charById?.[id];
  for (const set of Object.values(state.charsByComponent || {})) for (const id of goneIds) set.delete(id);
  delete state.phrasesByWord?.[w.id];
  for (const key of Object.keys(state.wordsByChar || {})) {
    if (goneChars.has(key)) delete state.wordsByChar[key];
    else state.wordsByChar[key] = state.wordsByChar[key].filter(x => x.dbId !== w.id);
  }
  state.deck = (state.deck || []).filter(c => !(c.isWord ? c.id === w.id : goneIds.has(c.id)));

  // Study status and SRS schedule are keyed by the text, shared by a character and a word that
  // are written the same: forget a key only when nothing with that text is left.
  const alive = key => state.WORDS.some(x => x.word === key) || state.CHARACTERS.some(c => c.char === key);
  for (const key of new Set([w.word, ...goneChars])) {
    if (alive(key)) continue;
    state.known.delete(key);
    state.unknown.delete(key);
    delete state.schedule?.[key];
  }
}

// Returns the database's answer when the word was deleted, or null (cancelled / failed).
export async function deleteWordFlow(word) {
  if (!word?.id || !state.supaUser) return null;
  const call = dry => supa.rpc('admin_delete_word', { p_id: word.id, p_dry_run: dry });
  try {
    const { data: pre, error } = await call(true);
    if (error || !pre) throw error || new Error('empty answer');
    if (pre.status === 'not_found') { window.alert(t('delWord.error')); return null; }

    const gone = (pre.deleted_chars || []).map(c => c.char).join(' ');
    const lines = [t('delWord.confirm').replace('{w}', word.word), ''];
    lines.push(gone ? t('delWord.lineChars').replace('{c}', gone) : t('delWord.lineNoChars'));
    if (pre.phrases_deleted) lines.push(t('delWord.linePhrases').replace('{n}', pre.phrases_deleted));
    if (pre.word_progress || pre.char_progress) lines.push(t('delWord.lineProgress'));
    if (!window.confirm(lines.join('\n'))) return null;

    const { data: out, error: err2 } = await call(false);
    if (err2 || out?.status !== 'deleted') throw err2 || new Error('not deleted');
    removeFromState(out);
    invalidateDictionaryCache();   // the saved copy still has the deleted rows
    return out;
  } catch (e) {
    console.error('delete word failed:', e);
    window.alert(`${t('delWord.error')}\n${e?.message || ''}`.trim());
    return null;
  }
}

async function processWord() {
  if (busy) return;
  const word = els.word.value.trim();
  const hsk = Number(els.hsk.value);
  if (!HAN_ONLY.test(word)) { setMsg(t('addWord.needWord'), 'err'); els.word.focus(); return; }
  if (!state.supaUser) { setMsg(t('texts.needLogin'), 'err'); return; }

  setBusy(true);
  setMsg(t('addWord.processing'));
  try {
    const token = await freshAccessToken();
    if (!token) { setMsg(t('texts.needLogin'), 'err'); return; }
    const resp = await fetch(`${SUPA_URL}/functions/v1/add-word`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ word, hsk }),
    });
    const out = await resp.json().catch(() => null);
    if (!resp.ok || !out) {
      console.error('add-word failed:', resp.status, out);
      setMsg(out?.error ? `${t('addWord.error')} (${out.error})` : t('addWord.error'), 'err');
      return;
    }
    if (out.status === 'exists') { setMsg(t('addWord.exists').replace('{w}', word), 'err'); return; }

    addToState(out);
    invalidateDictionaryCache();   // the saved copy of the dictionary does not have the new rows
    onCreated(out);
    const nChars = (out.chars || []).length;
    setMsg(t('addWord.done').replace('{w}', word).replace('{c}', nChars).replace('{p}', out.phrases ?? 0), 'ok');
    els.word.value = '';
  } catch (e) {
    console.error('add-word failed:', e);
    setMsg(t('addWord.error'), 'err');
  } finally {
    setBusy(false);
  }
}

// Wires the "+" button. `done` runs after a word was created (to repaint Groups).
export function initAddWord(button, done) {
  onCreated = done || (() => {});
  button.addEventListener('click', open);
}
