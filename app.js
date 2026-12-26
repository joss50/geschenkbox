/* Geschenkbox – Karten und Geschenke festhalten: erhalten, verschenkt, Ideen.
   Alle Daten liegen lokal auf dem Gerät (IndexedDB). Verschlüsselter Sync siehe sync.js. */

const DB_NAME = 'geschenkbox';
const DB_VERSION = 1;

const DEFAULT_OCCASIONS = [
  { id: 'geburtstag', name: 'Geburtstag', color: '#e8a33d' },
  { id: 'weihnachten', name: 'Weihnachten', color: '#e0674a' },
  { id: 'ostern', name: 'Ostern', color: '#9fc48a' },
  { id: 'hochzeit', name: 'Hochzeit', color: '#e58fb0' },
  { id: 'geburt', name: 'Geburt & Taufe', color: '#86aedb' },
  { id: 'konfirmation', name: 'Konfirmation & Kommunion', color: '#b48ce0' },
  { id: 'jubilaeum', name: 'Jubiläum', color: '#d4af37' },
  { id: 'einladung', name: 'Einladung & Mitbringsel', color: '#6fd0c0' },
  { id: 'sonstiges', name: 'Sonstiges', color: '#8f8a6e' },
];
// Die eigenen Namen stehen in familie.js. Die Datei bleibt auf dem Mac und wird nicht veröffentlicht;
// andere Geräte bekommen die Namen über den verschlüsselten Sync.
const LOCAL_PEOPLE = window.GB_FAMILIE || [];
const DEFAULT_PEOPLE = [...LOCAL_PEOPLE, { id: 'familie', name: 'Familie', color: '#c9a36b' }];
const KINDS = {
  received: { title: 'Erhalten', icon: '🎁' },
  given: { title: 'Verschenkt', icon: '💝' },
  idea: { title: 'Ideen & Wünsche', icon: '💡' },
};

const $ = (id) => document.getElementById(id);
const moneyFmt = Object.fromEntries(['EUR', 'USD'].map((c) => [c, new Intl.NumberFormat('de-DE', { style: 'currency', currency: c })]));
const curOf = (r) => (r.currency === 'USD' ? 'USD' : 'EUR'); // ältere Einträge ohne Angabe sind Euro
const money = (n, cur) => moneyFmt[cur].format(n);
const dateFmt = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });

let db;
let items = [];        // lebende Einträge
let tombstones = [];   // gelöschte Einträge (für den Sync)
let occasions = [];
let occasionsUpdatedAt = 0;
let people = [];       // unsere Familie
let peopleUpdatedAt = 0;
let editing = null;    // { item, pages }
let currentView = 'all';
const filters = { q: '', from: '', to: '', occ: '', year: '', open: false };

/* ---------- IndexedDB ---------- */

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('items')) d.createObjectStore('items', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function tx(store, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    fn(t.objectStore(store));
    t.oncomplete = () => resolve();
    t.onerror = t.onabort = () => reject(t.error);
  });
}
const getAll = (store) => new Promise((resolve, reject) => {
  const r = db.transaction(store).objectStore(store).getAll();
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
const put = (store, val) => tx(store, 'readwrite', (s) => s.put(val));
const del = (store, key) => tx(store, 'readwrite', (s) => s.delete(key));

async function loadAll() {
  const all = await getAll('items');
  items = all.filter((r) => !r.deleted);
  tombstones = all.filter((r) => r.deleted);
  const meta = await getAll('meta');
  const o = meta.find((m) => m.key === 'occasions');
  occasions = o ? o.value : structuredClone(DEFAULT_OCCASIONS);
  occasionsUpdatedAt = o?.updatedAt || 0;
  const p = meta.find((m) => m.key === 'people');
  people = p ? p.value : structuredClone(DEFAULT_PEOPLE);
  peopleUpdatedAt = p?.updatedAt || (LOCAL_PEOPLE.length ? 1 : 0); // 1 = gewinnt gegen leere Voreinstellung
}
async function saveOccasions() {
  occasionsUpdatedAt = Date.now();
  await put('meta', { key: 'occasions', value: occasions, updatedAt: occasionsUpdatedAt });
  Sync.schedule();
}
async function savePeople() {
  peopleUpdatedAt = Date.now();
  await put('meta', { key: 'people', value: people, updatedAt: peopleUpdatedAt });
  Sync.schedule();
}

/* ---------- Hilfen ---------- */

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const localISO = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const today = () => localISO(new Date());
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const fmtDate = (iso) => (iso ? dateFmt.format(new Date(iso + 'T12:00:00')) : '');
const same = (a, b) => a.localeCompare(b, 'de', { sensitivity: 'accent' }) === 0;
const has = (list, name) => (list || []).some((n) => same(n, name));
const occById = (id) => occasions.find((o) => o.id === id);
const splitNames = (s) => s.split(',').map((x) => x.replace(/\s+/g, ' ').trim()).filter((x, i, a) => x && a.findIndex((y) => same(x, y)) === i);
const safeLink = (u) => (/^https?:\/\//i.test(u || '') ? u : '');

function parseAmount(str) {
  let s = String(str || '').replace(/[^\d,.]/g, '');
  if (/^\d{1,3}(,\d{3})+(\.\d*)?$/.test(s) || /^\d+,\d{3}\.\d*$/.test(s)) s = s.replace(/,/g, ''); // 1,200.50
  else if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  const n = parseFloat(s);
  return isNaN(n) ? 0 : Math.round(n * 100) / 100;
}
const amountToInput = (n) => (n ? n.toFixed(2).replace('.', ',') : '');
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), 2600);
}
function lsGet(k) { try { return localStorage.getItem('geschenkbox.' + k); } catch { return null; } }
function lsSet(k, v) { try { localStorage.setItem('geschenkbox.' + k, v); } catch {} }

/* Alle bekannten Namen: erst die Familie, dann nach Häufigkeit */
function knownNames() {
  const count = new Map();
  const spelling = new Map();
  items.forEach((r) => [...(r.from || []), ...(r.to || [])].forEach((n) => {
    const k = n.toLowerCase();
    if (!spelling.has(k)) spelling.set(k, n);
    count.set(k, (count.get(k) || 0) + 1);
  }));
  const fam = people.map((p) => p.name);
  const rest = [...count.keys()].filter((k) => !fam.some((f) => same(f, k))).sort((a, b) => count.get(b) - count.get(a) || a.localeCompare(b, 'de'));
  return [...fam, ...rest.map((k) => spelling.get(k))];
}
const me = () => lsGet('me') || people[0]?.name || '';

/* ---------- Liste & Filter ---------- */

function fillSelect(sel, values, current, allLabel) {
  sel.innerHTML = `<option value="">${allLabel}</option>` + values.map(([v, l]) => `<option value="${escapeHtml(v)}">${escapeHtml(l)}</option>`).join('');
  sel.value = current;
  if (sel.selectedIndex < 0) sel.value = '';
  sel.classList.toggle('on', Boolean(sel.value));
  return sel.value;
}

function renderFilters() {
  const names = (key) => {
    const m = new Map();
    items.forEach((r) => (r[key] || []).forEach((n) => { if (!m.has(n.toLowerCase())) m.set(n.toLowerCase(), n); }));
    return [...m.values()].sort((a, b) => a.localeCompare(b, 'de')).map((n) => [n, n]);
  };
  filters.from = fillSelect($('fltFrom'), names('from'), filters.from, 'Alle');
  filters.to = fillSelect($('fltTo'), names('to'), filters.to, 'Alle');
  filters.occ = fillSelect($('fltOcc'), occasions.map((o) => [o.id, o.name]), filters.occ, 'Alle');
  const years = [...new Set(items.filter((r) => r.kind !== 'idea' && r.date).map((r) => r.date.slice(0, 4)))].sort().reverse();
  filters.year = fillSelect($('fltYear'), years.map((y) => [y, y]), filters.year, 'Alle');
  const ideas = currentView === 'idea';
  $('fltFromBox').classList.toggle('hidden', ideas);
  $('fltYearBox').classList.toggle('hidden', ideas);
}

function matches(r) {
  const ideas = currentView === 'idea';
  if (!ideas && filters.from && !has(r.from, filters.from)) return false;
  if (filters.to && !has(r.to, filters.to)) return false;
  if (filters.occ && r.occasion !== filters.occ) return false;
  if (!ideas && filters.year && (r.kind === 'idea' || (r.date || '').slice(0, 4) !== filters.year)) return false;
  if (filters.open && !isOpen(r)) return false;
  const q = filters.q.trim().toLowerCase();
  if (!q) return true;
  const hay = [...(r.from || []), ...(r.to || []), r.gift, r.note, occById(r.occasion)?.name, KINDS[r.kind].title,
    r.wish ? 'wunsch' : '', r.date, fmtDate(r.date), amountToInput(r.amount), r.amount ? (curOf(r) === 'USD' ? 'dollar usd $' : 'euro €') : '', r.link].join(' ').toLowerCase();
  return q.split(/\s+/).every((w) => hay.includes(w));
}
const isOpen = (r) => r.kind === 'received' && !r.thanked;
// Summen je Währung getrennt, es wird nichts umgerechnet
const sumText = (rs) => ['EUR', 'USD'].map((c) => [c, rs.filter((r) => curOf(r) === c).reduce((s, r) => s + (r.amount || 0), 0)])
  .filter(([, n]) => n).map(([c, n]) => money(n, c)).join(' + ');

function rowHtml(r) {
  const o = occById(r.occasion);
  const from = (r.from || []).join(', '), to = (r.to || []).join(', ');
  const title = r.gift || (r.amount ? 'Geld' : r.pages.length ? 'Karte' : 'Eintrag');
  const who = r.kind === 'idea'
    ? (to ? `${r.wish ? 'Wunsch von' : 'für'} ${to}` : r.wish ? 'Wunsch' : 'noch offen, für wen')
    : [from && `von ${from}`, to && `für ${to}`].filter(Boolean).join(' ');
  const thumb = r.pages[0] ? `<img class="thumb" src="${r.pages[0]}" alt="">` : `<div class="thumb file-thumb">${r.wish ? '⭐️' : KINDS[r.kind].icon}</div>`;
  return `<li><button class="receipt" data-id="${escapeHtml(r.id)}">
    ${thumb}
    <span class="r-main">
      <span class="r-vendor">${escapeHtml(title)}</span>
      <span class="r-who">${escapeHtml(who)}</span>
      <span class="r-sub">${r.kind === 'idea' ? '' : escapeHtml(fmtDate(r.date))}
        ${o ? `<span class="chip" style="color:${escapeHtml(o.color)};border-color:${escapeHtml(o.color)}">${escapeHtml(o.name)}</span>` : ''}
        ${isOpen(r) ? '<span class="chip open">Dank offen</span>' : ''}</span>
    </span>
    <span class="r-amount">${r.amount ? (r.kind === 'idea' ? 'ca. ' : '') + money(r.amount, curOf(r)) : ''}</span>
  </button></li>`;
}

function renderList() {
  renderFilters();
  const openCount = items.filter(isOpen).length;
  if (currentView === 'given' || currentView === 'idea' || !openCount) filters.open = false;
  $('openThanks').classList.toggle('hidden', !openCount || currentView === 'given' || currentView === 'idea');
  $('openThanks').classList.toggle('active', filters.open);
  $('openThanks').textContent = `Dank offen: ${openCount}`;

  const found = items.filter(matches);
  const inView = currentView === 'all' ? found : found.filter((r) => r.kind === currentView);
  const active = Boolean(filters.q || filters.from || filters.to || filters.occ || filters.year || filters.open);
  $('fltReset').classList.toggle('hidden', !active);
  const total = sumText(inView);
  $('listInfo').textContent = plural(inView.length, 'Eintrag', 'Einträge') + (total && currentView !== 'all' ? ` · ${currentView === 'idea' ? 'ca. ' : ''}${total}` : '');

  const kinds = currentView === 'all' ? ['received', 'given', 'idea'] : [currentView];
  const html = kinds.map((k) => {
    const rs = inView.filter((r) => r.kind === k)
      .sort((a, b) => (k === 'idea' ? 0 : (b.date || '').localeCompare(a.date || '')) || b.createdAt - a.createdAt);
    if (!rs.length) return '';
    const s = sumText(rs);
    const head = currentView === 'all' ? `<h3>${KINDS[k].icon} ${KINDS[k].title} <small>${rs.length}${s ? ` · ${k === 'idea' ? 'ca. ' : ''}${s}` : ''}</small></h3>` : '';
    return `${head}<ul class="receipt-list">${rs.map(rowHtml).join('')}</ul>`;
  }).join('');
  const emptyText = {
    all: 'Noch nichts erfasst.<br>Scanne unten eine Karte oder sprich einfach ein, wer was geschenkt hat.',
    received: 'Noch keine erhaltenen Geschenke.', given: 'Noch keine verschenkten Geschenke.',
    idea: 'Noch keine Ideen.<br>Sprich zum Beispiel: „Idee für Oma Inge: Ohrringe, ungefähr 80 Euro“.',
  }[currentView];
  $('list').innerHTML = html || `<div class="empty">${active ? 'Keine Treffer.' : emptyText}</div>`;
  $('list').querySelectorAll('.receipt').forEach((b) => b.addEventListener('click', () => openEdit(items.find((r) => r.id === b.dataset.id))));
}
const renderAll = renderList;

function switchView(view) {
  currentView = view;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  renderList();
}

/* ---------- Eintrag bearbeiten ---------- */

const currentKind = () => document.querySelector('input[name=fKind]:checked').value;

function setKind(kind) {
  document.querySelector(`input[name=fKind][value=${kind}]`).checked = true;
  const idea = kind === 'idea';
  $('fromField').classList.toggle('hidden', idea);
  $('dateField').classList.toggle('hidden', idea);
  $('linkField').classList.toggle('hidden', !idea);
  $('wishRow').classList.toggle('hidden', !idea);
  $('thanksRow').classList.toggle('hidden', kind !== 'received');
  $('giftLabel').textContent = idea ? 'Idee' : 'Geschenk';
  $('amountLabel').textContent = idea ? 'Preis ca.' : 'Betrag';
  $('toLabel').textContent = idea && $('fWish').checked ? 'Wer wünscht sich das' : 'Für wen';
  const stored = editing?.item;
  const conv = stored?.kind === 'idea' && idea;
  $('convertBtn').classList.toggle('hidden', !conv);
  $('convertBtn').textContent = $('fWish').checked ? '🎁 Wunsch wurde erfüllt' : '💝 Wurde verschenkt';
  renderNameChips();
}

/* Namen antippen statt tippen; beim Tippen werden passende Namen vorgeschlagen */
function renderNameChips() {
  const kind = currentKind();
  const all = knownNames();
  const famFirst = { from: kind === 'given', to: kind !== 'given' };
  [['from', 'fFrom', 'fromChips'], ['to', 'fTo', 'toChips']].forEach(([key, inputId, boxId]) => {
    const input = $(inputId);
    const chosen = splitNames(input.value);
    const typing = document.activeElement === input ? input.value.split(',').pop().trim().toLowerCase() : '';
    const isFam = (n) => people.some((p) => same(p.name, n));
    let list = [...all].sort((a, b) => (isFam(b) === famFirst[key]) - (isFam(a) === famFirst[key]));
    if (typing && !all.some((n) => same(n, typing))) list = list.filter((n) => n.toLowerCase().includes(typing));
    $(boxId).innerHTML = list.slice(0, 8).map((n) => `<button type="button" class="pchip ${has(chosen, n) ? 'active' : ''}" data-n="${escapeHtml(n)}"
      style="--pc:${escapeHtml(people.find((p) => same(p.name, n))?.color || '#d4af37')}">${escapeHtml(n)}</button>`).join('');
    $(boxId).querySelectorAll('.pchip').forEach((b) => {
      b.addEventListener('mousedown', (e) => e.preventDefault()); // Fokus im Feld behalten
      b.addEventListener('click', () => {
        const n = b.dataset.n;
        let names = splitNames(input.value);
        if (typing && !all.some((x) => same(x, typing))) names = names.slice(0, -1); // angefangenes Wort ersetzen
        input.value = (has(names, n) ? names.filter((x) => !same(x, n)) : [...names, n]).join(', ');
        renderNameChips();
      });
    });
  });
}

function renderLink() {
  const u = safeLink($('fLink').value.trim());
  $('linkOpen').classList.toggle('hidden', !u);
  if (u) $('linkOpen').href = u;
}

function renderEditPages() {
  const box = $('editPages');
  box.innerHTML = editing.pages.map((p, i) => `<div class="page"><img src="${p}" data-i="${i}" alt="Kartenfoto ${i + 1}"><button class="rm" data-i="${i}" aria-label="Foto entfernen">✕</button></div>`).join('');
  box.querySelectorAll('img').forEach((im) => im.addEventListener('click', () => openViewer(editing.pages)));
  box.querySelectorAll('.rm').forEach((b) => b.addEventListener('click', () => {
    if (!confirm('Dieses Foto entfernen?')) return;
    editing.pages.splice(+b.dataset.i, 1);
    renderEditPages();
  }));
}

function openEdit(item, firstPage) {
  const kind = item?.kind || (currentView === 'all' ? 'received' : currentView);
  editing = { item: item || null, pages: item ? item.pages.slice() : firstPage ? [firstPage] : [] };
  $('editTitle').textContent = item ? 'Eintrag bearbeiten' : 'Neuer Eintrag';
  $('fOccasion').innerHTML = '<option value="">–</option>' + occasions.map((o) => `<option value="${escapeHtml(o.id)}">${escapeHtml(o.name)}</option>`).join('');
  $('fFrom').value = (item?.from || []).join(', ');
  $('fTo').value = (item?.to || []).join(', ');
  $('fGift').value = item?.gift || '';
  $('fAmount').value = amountToInput(item?.amount);
  $('fCurrency').value = item?.amount ? curOf(item) : lsGet('currency') || 'EUR';
  $('fOccasion').value = occById(item?.occasion) ? item.occasion : '';
  $('fDate').value = item ? item.date || '' : today();
  $('fLink').value = item?.link || '';
  renderLink();
  $('fNote').value = item?.note || '';
  $('fThanked').checked = Boolean(item?.thanked);
  $('fWish').checked = Boolean(item?.wish);
  $('voiceText').value = '';
  setVoiceHint('Zum Beispiel: „Von Oma Inge für Paul zum Geburtstag, 50 Euro und ein Buch“');
  $('editDelete').classList.toggle('hidden', !item);
  setKind(kind);
  renderEditPages();
  $('editSheet').classList.remove('hidden');
  document.querySelector('#editSheet .sheet-inner').scrollTop = 0;
}
function closeEdit() {
  stopVoice();
  editing = null;
  $('editSheet').classList.add('hidden');
  Sync.schedule(500);
}

const formState = () => JSON.stringify([currentKind(), ...['fFrom', 'fTo', 'fGift', 'fAmount', 'fOccasion', 'fLink', 'fNote'].map((i) => $(i).value)]);

async function saveEdit() {
  if (!editing || editing.saving) return;
  const kind = currentKind();
  const old = editing.item;
  const rec = {
    id: old?.id || uid(), kind,
    from: kind === 'idea' ? [] : splitNames($('fFrom').value),
    to: splitNames($('fTo').value),
    gift: $('fGift').value.trim(),
    amount: parseAmount($('fAmount').value),
    currency: $('fCurrency').value,
    occasion: $('fOccasion').value,
    date: kind === 'idea' ? '' : $('fDate').value,
    link: $('fLink').value.trim(),
    note: $('fNote').value.trim(),
    thanked: kind === 'received' && $('fThanked').checked,
    wish: kind === 'idea' && $('fWish').checked,
    createdAt: old?.createdAt || Date.now(),
    updatedAt: Date.now(),
    pages: editing.pages,
  };
  if (!rec.gift && !rec.amount && !rec.pages.length && !rec.from.length && !rec.to.length && !rec.note) return toast('Der Eintrag ist noch leer.');
  editing.saving = true;
  try {
    rec.pageIds = await Promise.all(rec.pages.map(Sync.pageHash));
    // entfernte Fotos merken, damit der Sync sie auch in der Ablage löscht
    rec.goneIds = [...new Set([...(old?.goneIds || []), ...(old?.pageIds || [])])].filter((id) => !rec.pageIds.includes(id));
    await put('items', rec);
  } catch (e) {
    editing.saving = false;
    return toast('Speichern fehlgeschlagen: ' + (e?.message || 'Speicher voll?'));
  }
  await loadAll();
  if (currentView !== 'all') currentView = kind;
  switchView(currentView);
  closeEdit();
  toast('Gesichert');
}

async function deleteEdit() {
  const r = editing?.item;
  if (!r || !confirm('Diesen Eintrag samt Fotos löschen? Das gilt für alle verbundenen Geräte.')) return;
  await put('items', { id: r.id, deleted: true, updatedAt: Date.now(), goneIds: [...new Set([...(r.goneIds || []), ...(r.pageIds || [])])] });
  await loadAll();
  renderAll();
  closeEdit();
  toast('Gelöscht');
}

function convertIdea() {
  const wish = $('fWish').checked;
  $('fDate').value = today();
  setKind(wish ? 'received' : 'given');
  $('fWish').checked = false;
  if (!wish && !$('fFrom').value) $('fFrom').value = me();
  renderNameChips();
  document.querySelector('#editSheet .sheet-inner').scrollTop = 0;
  toast('Bitte prüfen und auf „Sichern“ tippen');
}

/* ---------- Fotos ---------- */

async function capture(source) {
  const canvas = await Crop.toWorkCanvas(source);
  const quad = await Crop.editor(canvas, Crop.detect(canvas));
  if (!quad) return null;
  return Crop.warp(canvas, quad).toDataURL('image/jpeg', 0.82);
}
let capturing = false;
async function addPhotos(fileList) {
  const files = [...fileList].filter((f) => f.type.startsWith('image/') || /\.(heic|heif|jpe?g|png|webp)$/i.test(f.name));
  if (!files.length) return toast('Bitte ein Bild wählen.');
  if (capturing) return;
  capturing = true;
  try {
    for (const f of files) {
      const page = await capture(f);
      if (!page) continue;
      if (editing) { editing.pages.push(page); renderEditPages(); } else openEdit(null, page);
    }
  } catch (e) {
    toast(e.message || 'Bild konnte nicht gelesen werden');
  } finally { capturing = false; }
}
function openViewer(pages) {
  $('viewerInfo').textContent = plural(pages.length, 'Foto', 'Fotos');
  $('viewerBody').innerHTML = pages.map((p) => `<img src="${p}" alt="">`).join('');
  $('viewer').classList.remove('hidden');
}
function setupDragDrop() {
  let depth = 0;
  const files = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  const show = (on) => $('dropOverlay').classList.toggle('hidden', !on);
  addEventListener('dragenter', (e) => { if (files(e)) { e.preventDefault(); depth++; show(true); } });
  addEventListener('dragover', (e) => { if (files(e)) e.preventDefault(); });
  addEventListener('dragleave', (e) => { if (files(e) && --depth <= 0) { depth = 0; show(false); } });
  addEventListener('drop', (e) => { if (files(e)) { e.preventDefault(); depth = 0; show(false); addPhotos(e.dataTransfer.files); } });
}

/* ---------- Sprache ---------- */

let rec = null;
function setVoiceHint(text, isError) {
  $('voiceHint').textContent = text;
  $('voiceHint').classList.toggle('is-error', Boolean(isError));
}
function voiceUi(on) {
  $('voiceBtn').classList.toggle('listening', on);
  $('voiceBtn').textContent = on ? '■ Fertig' : '🎤 Sprechen';
}
function stopVoice() {
  const r = rec;
  rec = null;
  voiceUi(false);
  try { r?.abort(); } catch {}
}
function dictation(msg) {
  setVoiceHint(msg || 'Tippe ins Feld und nutze das Diktat-Mikrofon der Tastatur.');
  $('voiceText').focus();
}
function micAllowed() {
  if (lsGet('mic') === null) {
    lsSet('mic', confirm('Mikrofon-Knopf nutzen?\n\nDie Aufnahme kann zur Erkennung an Apple oder den Browser-Anbieter gehen. Bei „Abbrechen“ nutzt du stattdessen das Diktat der Tastatur. Das lässt sich in den Einstellungen ändern.') ? '1' : '0');
  }
  return lsGet('mic') === '1';
}
function startVoice() {
  if (rec) { rec.stop(); return; }
  if (!Voice.supported()) return dictation();
  if (!micAllowed()) return dictation();
  const ed = editing;
  voiceUi(true);
  setVoiceHint('Ich höre zu …');
  try {
    const mine = rec = Voice.listen({
      onInterim: (t) => { if (rec === mine) $('voiceText').value = t; },
      onError: (e) => {
        if (rec !== mine) return;
        rec = null; voiceUi(false);
        if (e === 'no-speech') setVoiceHint('Nichts gehört – tippe nochmal auf „Sprechen“.', true);
        else dictation('Das Mikrofon ist hier nicht verfügbar. Nutze das Diktat der Tastatur im Feld.');
      },
      onEnd: (t) => {
        if (rec !== mine) return;
        rec = null; voiceUi(false);
        if (editing !== ed) return;
        if (t) applyVoice(t); else setVoiceHint('Nichts gehört – tippe nochmal auf „Sprechen“.', true);
      },
    });
  } catch { rec = null; voiceUi(false); dictation(); }
}
function applyVoice(text) {
  if (!text.trim() || !editing) return;
  const p = Voice.parse(text, { names: knownNames(), family: people.map((x) => x.name), me: me(), occasions, kind: currentKind() });
  if (p.kind === 'idea') $('fWish').checked = p.wish || $('fWish').checked;
  if (p.from.length) $('fFrom').value = p.from.join(', ');
  if (p.to.length) $('fTo').value = p.to.join(', ');
  if (p.gift) $('fGift').value = p.gift;
  if (p.amount) { $('fAmount').value = amountToInput(p.amount); $('fCurrency').value = p.currency; }
  if (p.occasion) $('fOccasion').value = p.occasion;
  if (p.date) $('fDate').value = p.date;
  if (p.note) $('fNote').value = p.note;
  if (p.thanked) $('fThanked').checked = true;
  $('voiceText').value = text;
  setKind(p.kind);
  setVoiceHint('Übernommen – bitte kurz prüfen.');
}

/* ---------- Einstellungen ---------- */

function renderEditable(ulId, list, { save, usedBy, onRename }) {
  const ul = $(ulId);
  ul.innerHTML = list.map((c, i) => `<li><input type="color" value="${escapeHtml(c.color)}" data-i="${i}" aria-label="Farbe">
    <input type="text" value="${escapeHtml(c.name)}" data-i="${i}" aria-label="Name"><button class="del-cat" data-i="${i}" aria-label="Entfernen">✕</button></li>`).join('');
  ul.querySelectorAll('input[type=color]').forEach((x) => x.addEventListener('change', async () => { list[x.dataset.i].color = x.value; await save(); renderAll(); }));
  ul.querySelectorAll('input[type=text]').forEach((x) => x.addEventListener('change', async () => {
    const e = list[x.dataset.i], old = e.name, name = x.value.replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
    if (!name) { x.value = old; return; }
    e.name = name;
    await save();
    if (onRename) await onRename(old, name);
    renderSettings(); renderAll();
  }));
  ul.querySelectorAll('.del-cat').forEach((b) => b.addEventListener('click', async () => {
    const e = list[b.dataset.i], n = usedBy(e);
    if (!confirm(`„${e.name}“ entfernen?${n ? ` ${plural(n, 'Eintrag bleibt', 'Einträge bleiben')} erhalten.` : ''}`)) return;
    list.splice(+b.dataset.i, 1);
    await save();
    renderSettings(); renderAll();
  }));
}

async function renameEverywhere(old, name) {
  let n = 0;
  for (const r of items) {
    if (!has(r.from, old) && !has(r.to, old)) continue;
    const fix = (l) => splitNames((l || []).map((x) => (same(x, old) ? name : x)).join(','));
    await put('items', { ...r, from: fix(r.from), to: fix(r.to), updatedAt: Date.now() });
    n++;
  }
  if (lsGet('me') && same(lsGet('me'), old)) lsSet('me', name);
  if (n) { await loadAll(); Sync.schedule(); }
  return n;
}

function renderSettings() {
  renderEditable('personEditList', people, { save: savePeople, usedBy: (p) => items.filter((r) => has(r.from, p.name) || has(r.to, p.name)).length, onRename: renameEverywhere });
  renderEditable('occEditList', occasions, { save: saveOccasions, usedBy: (o) => items.filter((r) => r.occasion === o.id).length });
  $('meSelect').innerHTML = people.map((p) => `<option>${escapeHtml(p.name)}</option>`).join('');
  $('meSelect').value = me();
  const others = knownNames().filter((n) => !people.some((p) => same(p.name, n)));
  $('mergeFrom').innerHTML = '<option value="">–</option>' + others.map((n) => `<option>${escapeHtml(n)}</option>`).join('');
  $('currencySelect').value = lsGet('currency') || 'EUR';
  $('micAllowed').checked = lsGet('mic') === '1';
  const photos = items.reduce((s, r) => s + r.pages.length, 0);
  $('storageInfo').textContent = `${plural(items.length, 'Eintrag', 'Einträge')} und ${plural(photos, 'Foto', 'Fotos')} auf diesem Gerät. Das Backup ist mit dem Passwort verschlüsselt, ohne Passwort lässt es sich nicht öffnen.`;
}
function openSettings(toSync) {
  renderSettings();
  Sync.render();
  $('settingsSheet').classList.remove('hidden');
  if (toSync) $('syncSection').scrollIntoView();
  else document.querySelector('#settingsSheet .sheet-inner').scrollTop = 0;
}

/* ---------- Backup (verschlüsselt) ---------- */

function backupPassword() {
  const pw = $('backupPassword').value;
  if (pw.length >= 8) return pw;
  toast('Bitte zuerst ein Backup-Passwort mit mindestens 8 Zeichen eingeben.');
  $('backupPassword').focus();
  return null;
}
async function exportBackup() {
  const pw = backupPassword();
  if (!pw) return;
  const data = await Sync.seal(JSON.stringify({ occasions, people, items }), pw);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify({ app: 'geschenkbox', version: 1, exportedAt: new Date().toISOString(), ...data })], { type: 'application/json' }));
  a.download = `geschenkbox-backup-${today()}.json`;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  $('backupPassword').value = '';
}
async function importBackup(input) {
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  const pw = backupPassword();
  if (!pw) return;
  let data;
  try {
    const w = JSON.parse(await file.text());
    if (w.app !== 'geschenkbox') throw new Error('Das ist kein Geschenkbox-Backup.');
    data = JSON.parse(await Sync.unseal(w, pw));
  } catch (e) {
    return toast(e.badKey ? 'Das Backup-Passwort passt nicht.' : e instanceof SyntaxError ? 'Die Datei ist kein gültiges Backup.' : e.message);
  }
  if (!confirm(`Backup mit ${plural(data.items.length, 'Eintrag', 'Einträgen')} laden? Neuere Änderungen auf diesem Gerät bleiben erhalten.`)) return;
  // Gelöschtes wird bewusst wiederhergestellt, neuere lebende Einträge bleiben
  const local = new Map(items.map((r) => [r.id, r]));
  const dead = new Set(tombstones.map((t) => t.id));
  let n = 0;
  for (const r of data.items) {
    const l = local.get(r.id);
    if (l && l.updatedAt >= r.updatedAt) continue;
    await put('items', dead.has(r.id) ? { ...r, updatedAt: Date.now() } : r);
    n++;
  }
  const add = (list, extra) => { const fresh = extra.filter((x) => !list.some((y) => y.id === x.id)); list.push(...fresh); return fresh.length; };
  if (add(occasions, data.occasions || [])) await saveOccasions();
  if (add(people, data.people || [])) await savePeople();
  await loadAll();
  $('backupPassword').value = '';
  renderSettings(); renderAll();
  Sync.schedule();
  toast(`${plural(n, 'Eintrag', 'Einträge')} geladen`);
}

/* ---------- Start ---------- */

async function init() {
  db = await openDB();
  await loadAll();
  navigator.storage?.persist?.().catch(() => {});

  if (!matchMedia('(pointer: coarse)').matches) { // Mac: Dateien statt Kamera
    $('scanLabel').textContent = 'Kartenfoto öffnen';
    $('pageCamBtn').classList.add('hidden');
  }

  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchView(t.dataset.view)));
  $('searchInput').addEventListener('input', (e) => { filters.q = e.target.value; renderList(); });
  [['fltFrom', 'from'], ['fltTo', 'to'], ['fltOcc', 'occ'], ['fltYear', 'year']].forEach(([id, k]) =>
    $(id).addEventListener('change', (e) => { filters[k] = e.target.value; renderList(); }));
  $('openThanks').addEventListener('click', () => { filters.open = !filters.open; renderList(); });
  $('fltReset').addEventListener('click', () => {
    Object.assign(filters, { q: '', from: '', to: '', occ: '', year: '', open: false });
    $('searchInput').value = '';
    renderList();
  });

  ['cameraInput', 'pageInput', 'imageInput'].forEach((id) => $(id).addEventListener('change', (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    if (files.length) addPhotos(files);
  }));
  setupDragDrop();

  $('manualBtn').addEventListener('click', () => { openEdit(); });
  $('voiceQuick').addEventListener('click', () => { openEdit(); startVoice(); });
  $('voiceBtn').addEventListener('click', startVoice);
  $('voiceApply').addEventListener('click', () => { stopVoice(); applyVoice($('voiceText').value); });
  $('voiceText').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); stopVoice(); applyVoice(e.target.value); e.target.blur(); } });

  document.querySelectorAll('input[name=fKind]').forEach((i) => i.addEventListener('change', () => setKind(currentKind())));
  $('fWish').addEventListener('change', () => setKind(currentKind()));
  ['fFrom', 'fTo'].forEach((id) => ['input', 'focus', 'blur'].forEach((ev) => $(id).addEventListener(ev, renderNameChips)));
  $('editCancel').addEventListener('click', () => {
    const isNew = !editing.item;
    if (isNew && (editing.pages.length || formState() !== JSON.stringify([currentKind(), '', '', '', '', '', '', ''])) && !confirm('Neuen Eintrag verwerfen?')) return;
    closeEdit();
  });
  $('editSave').addEventListener('click', saveEdit);
  $('editDelete').addEventListener('click', deleteEdit);
  $('convertBtn').addEventListener('click', convertIdea);
  $('viewerClose').addEventListener('click', () => $('viewer').classList.add('hidden'));
  $('fLink').addEventListener('input', renderLink);

  $('settingsBtn').addEventListener('click', () => openSettings(false));
  $('settingsClose').addEventListener('click', () => $('settingsSheet').classList.add('hidden'));
  $('meSelect').addEventListener('change', (e) => lsSet('me', e.target.value));
  $('currencySelect').addEventListener('change', (e) => lsSet('currency', e.target.value));
  $('micAllowed').addEventListener('change', (e) => lsSet('mic', e.target.checked ? '1' : '0'));
  $('addPersonBtn').addEventListener('click', async () => {
    const name = $('newPersonName').value.replace(/,/g, ' ').trim();
    if (!name) return;
    if (people.some((p) => same(p.name, name))) return toast('Den Namen gibt es schon.');
    people.push({ id: uid(), name, color: $('newPersonColor').value });
    $('newPersonName').value = '';
    await savePeople(); renderSettings(); renderAll();
  });
  $('addOccBtn').addEventListener('click', async () => {
    const name = $('newOccName').value.trim();
    if (!name) return;
    occasions.push({ id: uid(), name, color: $('newOccColor').value });
    $('newOccName').value = '';
    await saveOccasions(); renderSettings(); renderAll();
  });
  $('mergeBtn').addEventListener('click', async () => {
    const old = $('mergeFrom').value, name = $('mergeTo').value.replace(/,/g, ' ').trim();
    if (!old || !name) return toast('Bitte beide Namen angeben.');
    if (!confirm(`„${old}“ überall in „${name}“ umbenennen?`)) return;
    const n = await renameEverywhere(old, name);
    $('mergeTo').value = '';
    renderSettings(); renderAll();
    toast(`${plural(n, 'Eintrag', 'Einträge')} geändert`);
  });
  $('exportBackup').addEventListener('click', exportBackup);
  $('importBackup').addEventListener('change', (e) => importBackup(e.target));

  switchView('all');
  await Sync.init();
}

init().catch((e) => {
  document.body.innerHTML = `<p style="padding:20px;color:#f2c94c">Fehler beim Start: ${escapeHtml(e.message)}</p>`;
});
