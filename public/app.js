import { supa } from './js/config.js';
import { state } from './js/state.js';
import { localizeRow, L, LANG_FIELDS, applyStaticTranslations } from './js/i18n.js';
import { loadUserPlan, syncUserProfile } from './js/auth.js';
import { loadProgressFromSupabase, loadSettingsFromSupabase, loadState } from './js/progress.js';
import { buildDeck, buildWordDeck, render, init, stats } from './js/cards.js';
import { renderGroups, renderProfile, renderSlang, setTheme } from './js/ui.js';
import { initPwaInstall } from './js/pwa-install.js';
import { refreshTexts, prefetchTexts } from './js/texts.js';
import { maybeDemoSwipe } from './js/coach.js';
import { showPasswordReset } from './js/password-reset.js';
import { cachedTable } from './js/data-cache.js';
import { DICTIONARY_TABLES as T } from './js/dictionary-tables.js';

// Paginated fetch — Supabase caps each request at 1000 rows. Grab the row count
// first, then fire every page in parallel (≈2 round-trips instead of N
// sequential ones). Falls back to sequential paging if the count is unavailable.
// orderBy may be a column or a list of columns: the order has to be TOTAL, or the pages overlap or
// skip rows (component_char has many rows per id_component, so it is ordered by both ids).
const ordered = (q, orderBy) => [].concat(orderBy).reduce((qq, col) => qq.order(col), q);

async function fetchAll(table, columns, orderBy = 'id') {
  const pageSize = 1000;

  const { count, error: cErr } = await supa
    .from(table)
    .select('*', { count: 'exact', head: true });

  if (!cErr && count != null) {
    const pages = Math.max(1, Math.ceil(count / pageSize));
    const results = await Promise.all(
      Array.from({ length: pages }, (_, p) =>
        ordered(supa.from(table).select(columns), orderBy).range(p * pageSize, (p + 1) * pageSize - 1)
      )
    );
    const all = [];
    for (const r of results) { if (r.error) throw r.error; all.push(...r.data); }
    return all;
  }

  // Fallback: sequential paging when no count header is returned.
  let from = 0, all = [];
  for (;;) {
    const { data, error } = await ordered(supa.from(table).select(columns), orderBy)
      .range(from, from + pageSize - 1);
    if (error) throw error;
    all = all.concat(data);
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return all;
}

// Tables that comfortably fit in one page — slang, radicals, pos_tags. fetchAll's
// count round-trip doubles their latency for nothing. Falls back to the paged path
// if one ever outgrows a page.
async function fetchSmall(table, columns, orderBy = 'id') {
  const pageSize = 1000;
  const { data, error } = await ordered(supa.from(table).select(columns), orderBy).range(0, pageSize - 1);
  if (error) throw error;
  return data.length < pageSize ? data : fetchAll(table, columns, orderBy);
}

// Dictionary tables are kept on the device (see js/data-cache.js): after the first launch the
// app starts from the saved copy with no network at all, and a stale copy is refreshed in the
// background. The fetchers below only run when there is nothing saved (or it is stale), so they
// are the ones that wait for the Supabase SDK, not the boot sequence.
//
// The tables and their columns live in js/dictionary-tables.js (also used to build the deploy
// snapshot). If you change a column list there, bump CACHE_VERSION in data-cache.js.
const sdkReady = () => window._supabaseReady;

// A table changed behind the scenes: repaint what depends on it, keeping the card on top.
const refreshViews = () => {
  state.deck = rebuildDeckKeepingTop();
  renderGroups();
};

// `apply(rows)` puts the rows in `state`; it runs for the saved copy and again for fresh rows.
function dict(name, fetcher, apply) {
  return cachedTable(name, async () => { await sdkReady(); return fetcher(); }, {
    onFresh: rows => { apply(rows); refreshViews(); },
  }).then(apply);
}

// Granular loaders so the boot sequence can put exactly the right table on the
// critical path: CHARACTERS for "characters" mode, WORDS for "words" mode.
const applyChars = chars => {
  chars.forEach(c => localizeRow(c, LANG_FIELDS.chars));
  state.CHARACTERS = chars;
  state.charById   = Object.fromEntries(chars.map(c => [c.id, c]));
};
const loadChars = () => dict('chars', () => fetchAll('chars', T.chars.columns, T.chars.order), applyChars);

const applyWords = words => {
  words.forEach(w => localizeRow(w, LANG_FIELDS.words));
  state.WORDS = words;
};
const loadWords = () => dict('words', () => fetchAll('words', T.words.columns, T.words.order), applyWords);

// Small lookup table: part-of-speech code → human-readable description.
// Shown on the word card's info page, so it's never on the critical path.
const applyPosTags = tags => {
  state._posTags = tags;   // keep raw rows so the map can be rebuilt per language
  state.POS_TAGS = Object.fromEntries(tags.map(t => [t.pos, L(t, 'description')]));
};
async function loadPosTags() {
  try {
    await dict('pos_tags', () => fetchSmall('pos_tags', T.pos_tags.columns, T.pos_tags.order), applyPosTags);
  } catch (e) {
    console.error('pos_tags failed to load (cards unaffected):', e);
  }
}

const applyRadicals = radicals => {
  radicals.forEach(r => localizeRow(r, LANG_FIELDS.radicals));
  state.RADICALS = radicals;
};
const loadRadicals = () => dict('radicals', () => fetchSmall('radicals', T.radicals.columns, T.radicals.order), applyRadicals);

// A few dozen rows. Kept out of loadRest() so it never queues behind the full
// chars/words download — see the boot sequence below.
async function loadSlang() {
  const slang = await fetchSmall('slang', 'id, slang, pinyin, literal, literal_es, meaning, meaning_es, origin, origin_es, image');
  // renderSlang uses phrase.id as the hanzi — map the `slang` column onto it.
  state.PHRASES  = slang.map(s => localizeRow({
    id:         s.slang,
    pinyin:     s.pinyin,
    literal:    s.literal,
    literal_es: s.literal_es,
    meaning:    s.meaning,
    meaning_es: s.meaning_es,
    origin:     s.origin,
    origin_es:  s.origin_es,
    image:      s.image,
  }, LANG_FIELDS.phrases));
}

// Components are optional — a failure here must never block chars/cards.
// Two tables that only make sense together: each one rebuilds the result when it arrives.
async function loadComponents() {
  try {
    let components = null, compChar = null;
    const build = () => {
      if (!components || !compChar) return;
      // Some components have null pinyin/meaning — coalesce so sort/search/render never crash.
      state.COMPONENTS = components.map(c => localizeRow({
        ...c,
        component: c.component ?? '',
        pinyin:    c.pinyin    ?? '',
        meaning:   c.meaning   ?? '',
      }, LANG_FIELDS.components));
      // component_char is many-to-many — build component id → set of char ids for filtering.
      const byComp = {};
      compChar.forEach(({ id_component, id_char }) => {
        (byComp[id_component] ||= new Set()).add(id_char);
      });
      state.charsByComponent = byComp;
    };
    await Promise.all([
      dict('components',
        () => fetchAll('components', T.components.columns, T.components.order),
        rows => { components = rows; build(); }),
      dict('component_char',
        () => fetchAll('component_char', T.component_char.columns, T.component_char.order),
        rows => { compChar = rows; build(); }),
    ]);
  } catch (e) {
    console.error('Components failed to load (chars/cards unaffected):', e);
  }
}

// Critical path for first paint: only the table the active mode's first card
// needs. Everything else streams in behind it via loadRest(). With a saved copy this
// does not wait for the network (nor for the Supabase SDK) at all.
async function loadCritical(mode) {
  await (mode === 'words' ? loadWords() : loadChars());
}

async function loadRest(mode) {
  await Promise.all([
    loadRadicals(),
    loadComponents(),
    loadPosTags(),
    mode === 'words' ? loadChars() : loadWords(),
  ]);
}
// Build the deck for whichever mode is active — words or characters.
const rebuildDeck = () =>
  state.groupsContent === 'words' ? buildWordDeck() : buildDeck(state.CHARACTERS);

// Rebuild the deck but keep whatever card is currently on top still in front, so
// an async load (progress/settings after auth) never yanks the card the user is
// already looking at out from under them on open. Falls back to a fresh build's
// order if that card is no longer in the deck (e.g. filtered out by settings).
const rebuildDeckKeepingTop = () => {
  const prevTopChar = state.deck && state.deck[0] && state.deck[0].char;
  const next = rebuildDeck();
  const i = prevTopChar ? next.findIndex(c => c.char === prevTopChar) : -1;
  if (i > 0) next.unshift(next.splice(i, 1)[0]);
  return next;
};

// Restore theme before first paint (default: iOS light)
try {
  setTheme(localStorage.getItem('shuazi-theme') || 'light');
} catch (e) {}

// Translate the static chrome to the saved language before first paint.
applyStaticTranslations();

// Handle return from Stripe payment
if (new URLSearchParams(window.location.search).get('upgraded') === '1') {
  window.history.replaceState({}, '', window.location.pathname);
  setTimeout(async () => {
    await window._supabaseReady;
    await loadUserPlan();
    state.deck = rebuildDeck();
    render();
    renderGroups();
    renderProfile();
  }, 2000);
}

const bootMode = state.groupsContent;

// Slang rides alongside the critical table rather than behind it: it's a few dozen
// rows, and loading it inside loadRest() queued it behind the whole chars/words
// download. Nothing is painted here — the deck's images would be fetched even on a
// tab the user never opens, since inactive screens are opacity:0, not display:none.
// Only repaint if they're already looking at it (tapped the tab during boot, or
// arrived via ?screen=slang), where the deck rendered empty.
window._supabaseReady
  .then(loadSlang)
  .then(() => {
    if (document.getElementById('screen-slang')?.classList.contains('active')) renderSlang();
  })
  .catch(e => console.error('slang failed to load (cards unaffected):', e));

loadCritical(bootMode).then(() => {
  // Paint the first card the instant its table is available — nothing else is
  // on the critical path.
  if (bootMode === 'words') {
    // No init() here: that path restores a *character* deck. Restore the shared
    // known/review marks from localStorage, then build a fresh word deck.
    const saved = loadState();
    if (saved) {
      state.known    = new Set(saved.known   || []);
      state.unknown  = new Set(saved.unknown || []);
      state.schedule = saved.schedule || {};
    }
    state.deck = buildWordDeck();
    render();
  } else {
    init(state.CHARACTERS);
  }
  initPwaInstall();

  // The remaining tables stream in behind the first paint.
  const restReady = loadRest(bootMode).then(() => {
    prefetchTexts();   // the Texts list is ready before the tab is first opened
    renderGroups();
    refreshTexts();
    // Refresh the card so its info page fills in (radical pinyin in chars mode,
    // per-character chips in words mode) — but only while the user is in a
    // neutral state, so we never interrupt a swipe or a revealed answer.
    const top = document.querySelector('#deck .card.top');
    if (top && top.dataset.page === '0' && top.dataset.answer !== '1') render();
    // First run: the top card demos the swipe by itself. Deferred to here so the
    // re-render above (which rebuilds the card DOM) can't wipe the animation.
    if (state.deck && state.deck.length) maybeDemoSwipe();
  });

  // Auth check in background: updates deck/progress once session is known.
  window._supabaseReady.then(async () => {
    // Arriving from an email-confirmation link? The custom Supabase template
    // points at our own domain (in the PWA scope) as
    //   {{ .SiteURL }}/?token_hash={{ .TokenHash }}&type=email
    // so an installed PWA can open it directly (see manifest launch_handler /
    // handle_links). Verify the token here, then strip the params so a refresh
    // is clean. On the browser this simply confirms the email as before.
    const params = new URLSearchParams(window.location.search);
    const tokenHash = params.get('token_hash');
    const otpType = params.get('type');
    if (tokenHash && otpType) {
      let ok = true;
      try {
        await supa.auth.verifyOtp({ type: otpType, token_hash: tokenHash });
      } catch (e) {
        ok = false;
        console.error('Token verification failed:', e);
      }
      params.delete('token_hash'); params.delete('type');
      const qs = params.toString();
      history.replaceState({}, '', window.location.pathname + (qs ? '?' + qs : '') + window.location.hash);
      // Password-recovery link → collect a new password (custom email template
      // points here with type=recovery, mirroring the confirm-signup flow). The
      // token is single-use: a reused/expired link fails verify → show that.
      if (otpType === 'recovery') showPasswordReset({ expired: !ok });
    }

    const { data: { session } } = await supa.auth.getSession();
    if (session) {
      state.supaUser = session.user;
      syncUserProfile();
      await loadUserPlan();
      await loadProgressFromSupabase();
      await loadSettingsFromSupabase();
      setTheme(state.theme);   // apply the account's saved theme
      await restReady;
      state.deck = rebuildDeckKeepingTop();
      render();
      renderGroups();
      renderProfile();
      refreshTexts();   // show/hide the admin-only "+" in Texts
    }
  });

  window._supabaseReady.then(() => {
    supa.auth.onAuthStateChange(async (event, session) => {
      state.supaUser = session?.user ?? null;
      if (event === 'PASSWORD_RECOVERY') showPasswordReset();
      if (event === 'SIGNED_IN') {
        syncUserProfile();
        await loadUserPlan();
        await loadProgressFromSupabase();
        await loadSettingsFromSupabase();
        setTheme(state.theme);   // apply the account's saved theme
        await restReady;
        state.deck = rebuildDeckKeepingTop();
        render();
        stats();
        renderGroups();
        renderProfile();
        refreshTexts();
      }
      if (event === 'SIGNED_OUT') {
        state.userPlan = 'free';
        state.isAdmin = false;
        state.known.clear(); state.unknown.clear();
        state.deck = rebuildDeck();
        render();
        stats();
        renderGroups();
        renderProfile();
        refreshTexts();
      }
    });
  });
}).catch(err => {
  console.error('Failed to load data:', err);
  document.getElementById('deck').innerHTML = '<div class="done"><div class="done-emoji">⚠️</div><h2>Error loading data</h2><p>Check the browser console for details.</p></div>';
});


// Treat localhost AND private-LAN IPs (the dev server reached from a phone via
// https://192.168.x.x:8000) as development. The service worker serves CSS/JS
// stale-while-revalidate, so on a dev host it hands back the previous build and
// changes only show up a reload late — misleading while iterating. In dev we skip
// registration and tear down any worker + caches left over from an earlier visit.
const isDevHost = /^(localhost|127\.0\.0\.1|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(location.hostname);

if ('serviceWorker' in navigator && !isDevHost) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js')
      .then(reg => console.log('SW registered', reg))
      .catch(err => console.log('SW fail', err));
  });
} else if ('serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations().then(rs => rs.forEach(r => r.unregister()));
  if (window.caches) caches.keys().then(ks => ks.forEach(k => caches.delete(k)));
}

window.addEventListener('appinstalled', () => {
  gtag('event', 'pwa_install');
});
