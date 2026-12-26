/* Sprachbefehl: gesprochenen Satz in Geschenk-Felder zerlegen, z. B.
   „Von Oma Inge für Paul zum Geburtstag, 50 Euro und ein Buch“. Die Auswertung läuft auf dem Gerät.
   Die Erkennung kommt aus der Mac-App (Apple Speech), dem Browser oder dem Tastatur-Diktat. */

const Voice = (() => {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const native = window.webkit?.messageHandlers?.speech;
  const MONTHS = ['januar', 'februar', 'märz', 'april', 'mai', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'dezember'];
  const WEEKDAYS = ['sonntag', 'montag', 'dienstag', 'mittwoch', 'donnerstag', 'freitag', 'samstag'];

  /* ---------- Zahlwörter ("dreiundzwanzig" → 23) ---------- */
  const UNITS = { ein: 1, eins: 1, eine: 1, zwei: 2, zwo: 2, drei: 3, vier: 4, fünf: 5, sechs: 6, sieben: 7, acht: 8, neun: 9 };
  const TEENS = { zehn: 10, elf: 11, zwölf: 12, dreizehn: 13, vierzehn: 14, fünfzehn: 15, sechzehn: 16, siebzehn: 17, achtzehn: 18, neunzehn: 19 };
  const TENS = { zwanzig: 20, dreißig: 30, dreissig: 30, vierzig: 40, fünfzig: 50, sechzig: 60, siebzig: 70, achtzig: 80, neunzig: 90 };

  function under100(w) {
    if (w === '') return 0;
    if (w in UNITS) return UNITS[w];
    if (w in TEENS) return TEENS[w];
    if (w in TENS) return TENS[w];
    const m = w.match(/^(.+?)und(.+)$/);
    return m && m[1] in UNITS && m[2] in TENS ? UNITS[m[1]] + TENS[m[2]] : null;
  }
  function under1000(w) {
    const i = w.indexOf('hundert');
    if (i < 0) return under100(w);
    const h = i === 0 ? 1 : UNITS[w.slice(0, i)];
    const r = under100(w.slice(i + 7));
    return h && r !== null ? h * 100 + r : null;
  }
  function wordToNumber(w) {
    const i = w.indexOf('tausend');
    if (i < 0) return under1000(w);
    const t = i === 0 ? 1 : under1000(w.slice(0, i));
    const r = under1000(w.slice(i + 7));
    return t && r !== null ? t * 1000 + r : null;
  }

  function normalize(text) {
    const toks = String(text).replace(/€/g, ' Euro ')
      .replace(/(?:US\s*)?\$\s*(\d[\d.,]*\d|\d)/g, (_, n) => `${/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(n) ? n.replace(/,/g, '') : n} Dollar`)
      .replace(/\$/g, ' Dollar ')
      .replace(/(?:\bUS[-\s]*|\bamerikanische[nr]?\s+)?\b(?:Dollars?|Balboas?)\b/gi, 'Dollar')
      .replace(/\beine[nm]\s+(?=dollar|euro)/gi, '1 ').split(/(\s+)/);
    for (let i = 0; i < toks.length; i++) {
      const w = toks[i].toLowerCase().replace(/[.,!?;:]+$/, '');
      if (!/^[a-zäöüß]+$/.test(w) || w === 'und') continue;
      if (/^(ein|eine|einen|einem|einer)$/.test(w) && !/^(euro|dollar)/i.test(toks[i + 2] || '')) continue;
      const n = wordToNumber(w);
      if (n) toks[i] = String(n) + toks[i].slice(w.length);
    }
    return toks.join('')
      .replace(/(\d)\s*komma\s*(\d)/gi, '$1,$2')
      .replace(/\s+/g, ' ').trim();
  }

  /* ---------- Hilfen ---------- */
  const pad = (n) => String(n).padStart(2, '0');
  const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const L = 'A-Za-zÄÖÜäöüßéèáàóç';
  const B = `(?<![${L}\\d])`, E = `(?![${L}])`; // Wortgrenzen, die Umlaute kennen
  const rx = (src, flags = 'i') => new RegExp(B + '(?:' + src + ')' + E, flags);

  // Treffer herausnehmen; der Strich verhindert, dass Nachbarwörter zusammenrutschen
  function take(st, re) {
    const m = st.text.match(re);
    if (m) st.text = st.text.slice(0, m.index) + ' | ' + st.text.slice(m.index + m[0].length);
    return m;
  }

  function dateFrom(day, month, year, now) {
    let y = year ? +year : now.getFullYear();
    if (y < 100) y += 2000;
    const d = new Date(y, month - 1, day, 12);
    if (d.getMonth() !== month - 1) return '';
    if (!year && d > now) d.setFullYear(y - 1);
    return iso(d);
  }

  /* ---------- Namen lesen ---------- */
  const HONOR = 'Oma|Opa|Omi|Opi|Uroma|Uropa|Tante|Onkel|Familie|Frau|Herrn?|Doktor|Dr\\.|Pate|Patin';
  const NOT_NAME = /^(Euro|Dollar|Cent|Geburtstag|Weihnachten|Ostern|Hochzeit|Taufe|Geburt|Geld|Buch|Bücher|Blumen|Gutschein|Karte|Geschenk|Wein|Schokolade|Idee|Wunsch|Notiz|Ich|Wir|Uns|Mir)$/;
  const DET = /^\s*(?:(?:meine[nrm]?|mein|unsere[nrm]?|unser|deine[nrm]?|der|die|den|dem)\s+)/i;

  // liest ab Position 0 von s: „Oma Inge und Karl“ -> { names, len }
  function readNames(s, names) {
    const known = [...names].sort((a, b) => b.length - a.length);
    const readOne = (t, onlySure) => {
      const lead = t.match(/^\s*/)[0].length;
      const det = t.match(DET)?.[0].length || 0;
      for (const off of new Set([lead, det || lead])) {
        const u = t.slice(off);
        for (const n of known) {
          if (u.slice(0, n.length).toLowerCase() !== n.toLowerCase()) continue;
          const rest = u.slice(n.length).match(new RegExp(`^(?:['’]?s|['’])?${E}`));
          // „Familie Müller“ ist nicht unsere „Familie“
          if (rest && /^familie$/i.test(n) && /^\s+[A-ZÄÖÜ]/.test(u.slice(n.length))) continue;
          if (rest) return { name: n, len: off + n.length + rest[0].length };
        }
      }
      const u = t.slice(det || lead);
      const h = u.match(new RegExp(`^(?:${HONOR})(?:\\s+[A-ZÄÖÜ][${L}-]+)?${E}`));
      if (h && !NOT_NAME.test(h[0].split(/\s+/)[1] || '')) return { name: h[0], len: (det || lead) + h[0].length };
      if (h) return { name: h[0].split(/\s+/)[0], len: (det || lead) + h[0].split(/\s+/)[0].length };
      if (onlySure === 'comma') return null;
      const w = u.match(new RegExp(`^[A-ZÄÖÜ][${L}-]+`));
      if (!w || NOT_NAME.test(w[0]) || /^\s*(der|die|den|dem)\s/i.test(t)) return null;
      let name = w[0];
      const w2 = u.slice(name.length).match(new RegExp(`^\\s+[A-ZÄÖÜ][${L}-]+`));
      if (w2 && !NOT_NAME.test(w2[0].trim())) name += w2[0];
      return { name: name.replace(/\s+/g, ' '), len: (det || lead) + name.length };
    };
    const out = [];
    let pos = 0;
    let one = readOne(s);
    while (one) {
      out.push(one.name);
      pos += one.len;
      const sep = s.slice(pos).match(/^\s*(,|und(?=\s))/i);
      if (!sep) break;
      one = readOne(s.slice(pos + sep[0].length), sep[1] === ',' ? 'comma' : '');
      if (one) pos += sep[0].length;
    }
    return { names: out, len: pos };
  }
  // Namen nach einem Signalwort lesen und samt Signalwort entfernen
  function takeNames(st, src, names) {
    const re = rx(src, 'gi');
    for (const m of st.text.matchAll(re)) {
      const at = m.index + m[0].length;
      const r = readNames(st.text.slice(at), names);
      if (!r.names.length) continue;
      st.text = st.text.slice(0, m.index) + ' | ' + st.text.slice(at + r.len);
      return r.names;
    }
    return [];
  }

  const OCC = [
    ['geburtstag', 'geburtstag|geburtstagsgeschenk'], ['weihnachten', 'weihnachten|weihnachtsgeschenk|heiligabend|heilig abend|nikolaus'],
    ['ostern', 'ostern|osterfest'], ['hochzeit', 'hochzeit|hochzeitstag|silberhochzeit|goldenen? hochzeit'], ['geburt', 'geburt|taufe'],
    ['konfirmation', 'konfirmation|kommunion|firmung'], ['jubilaeum', 'jubiläum|dienstjubiläum'], ['einladung', 'einladung|mitbringsel|gastgeschenk|einzug|einweihung'],
  ];
  const EDGE = /^(?:und|oder|ein|eine|einen|einem|einer|der|die|das|den|dem|zu|zum|zur|von|vom|für|an|am|im|als|über|mit|es|gab|gibt|etwa|ungefähr|circa|ca\.?|rund|so|also|da|dann|noch|auch|sich|heute|geschenk|geschenkidee|idee|wunsch|neue[rns]?|eintrag|bitte|ähm?|okay|ok|dafür|kostet|wäre|ist|war)$/i;
  const VERBS = rx('ich|wir|mir|mich|uns|habe|haben|hab|hat|hatte|hatten|bekommen|bekam|erhalten|gekriegt|geschenkt|verschenkt|schenkten|schenkte|schenken|schenkt|wünscht|wünschen|wünsche|wurde|wurden|könnten?|gegeben|überreicht|mitgebracht', 'gi');

  /* ---------- Satz zerlegen ---------- */
  function parse(raw, { names = [], family = [], me = '', occasions = [], kind = 'received' } = {}, now = new Date()) {
    const st = { text: ' ' + normalize(raw) + ' ' };
    const out = { kind, wish: false, from: [], to: [], gift: '', amount: 0, currency: 'EUR', occasion: '', date: '', note: '', thanked: false };
    const has = (src) => rx(src).test(st.text);
    const isFamily = (n) => family.some((f) => f.toLowerCase() === n.toLowerCase());
    const house = family.find((f) => /^familie$/i.test(f)) || me;

    const note = take(st, /(?:notiz|bemerkung|anmerkung)\s*:?\s+(.+)$/i);
    if (note) out.note = cap(note[1].replace(/[|.\s]+$/, '').trim());
    if (take(st, rx('(?:schon |bereits )?bedankt'))) out.thanked = true;

    /* Betrag */
    const AMOUNT = [
      [/(\d{1,3}(?:\.\d{3})+)(?:,(\d{1,2}))?\s*-?\s*(?:euro|dollar)/i, (m) => +m[1].replace(/\./g, '') + +(m[2] || '0').padEnd(2, '0') / 100],
      [/(\d{1,6})[,.](\d{1,2})\s*-?\s*(?:euro|dollar)/i, (m) => +m[1] + +m[2].padEnd(2, '0') / 100],
      [/(\d{1,6})\s*(?:euro|dollar)\s*(?:und\s*)?(\d{1,2})\s*(?:cent|ct)/i, (m) => +m[1] + +m[2] / 100],
      [/(\d{1,6})\s*(?:euro|dollar)\s+(\d{1,2})(?=\s*(?:[.,|]|$))/i, (m) => +m[1] + +m[2] / 100],
      [/(\d{1,6})\s*-?\s*(?:euro|dollar)/i, (m) => +m[1]],
    ];
    for (const [re, val] of AMOUNT) {
      const m = take(st, new RegExp(re.source + E + '-?', 'i'));
      if (m) { out.currency = /dollar/i.test(m[0]) ? 'USD' : 'EUR'; out.amount = Math.round(val(m) * 100) / 100; break; }
    }

    /* Anlass (vor dem Datum, wegen „zum 40. Geburtstag“) */
    const own = occasions.filter((o) => !OCC.some(([id]) => id === o.id) && o.id !== 'sonstiges').map((o) => [o.id, o.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')]);
    let xmasYear = '';
    for (const [id, words] of [...own, ...OCC]) {
      if (!occasions.some((o) => o.id === id)) continue;
      const m = take(st, rx(`(?:(?:zum|zur|zu|am|an)\\s+)?(?:(?:seinem|seiner|ihrem|ihrer|meinem|meiner|unserer|unserem)\\s+)?(?:(\\d{1,3})\\.\\s*)?(?:${words})(?:\\s+(20\\d\\d))?`));
      if (!m) continue;
      out.occasion = id;
      if (m[1] && !out.note) out.note = `${m[1]}. ${occasions.find((o) => o.id === id).name}`;
      xmasYear = m[2] || '';
      break;
    }

    /* Datum */
    let m;
    if ((m = take(st, rx('vorgestern|gestern|heute')))) {
      const d = new Date(now); d.setDate(d.getDate() - { heute: 0, gestern: 1, vorgestern: 2 }[m[0].toLowerCase()]);
      out.date = iso(d);
    } else if ((m = take(st, new RegExp(`(?:am\\s+)?(\\d{1,2})\\.?\\s*(${MONTHS.join('|')})(?:\\s+(\\d{4}))?${E}`, 'i')))) {
      out.date = dateFrom(+m[1], MONTHS.indexOf(m[2].toLowerCase()) + 1, m[3], now);
    } else if ((m = take(st, /(?:am\s+)?(\d{1,2})\.\s?(\d{1,2})\.(?:\s?(\d{4}|\d{2})(?!\d))?/))) {
      out.date = dateFrom(+m[1], +m[2], m[3], now);
    } else if ((m = take(st, rx(`(?:am\\s+)?(letzte[nm]?\\s+|vergangene[nm]?\\s+)?(${WEEKDAYS.join('|')})`)))) {
      let diff = (now.getDay() - WEEKDAYS.indexOf(m[2].toLowerCase()) + 7) % 7;
      if (diff === 0 && m[1]) diff = 7;
      const d = new Date(now); d.setDate(d.getDate() - diff);
      out.date = iso(d);
    } else if (out.occasion === 'weihnachten') {
      const y = xmasYear || (iso(now).slice(5) >= '12-24' ? now.getFullYear() : now.getFullYear() - 1);
      if (xmasYear || now - new Date(+y, 11, 24) < 60 * 864e5) out.date = `${y}-12-24`;
    }

    /* Wer beschenkt wen? */
    const gotIt = has('bekommen|erhalten|gekriegt|bekam|bekamen');
    const gave = has('geschenkt|verschenkt|schenkten|schenkte|überreicht|gegeben|mitgebracht');
    let subject = [];
    const hat = st.text.match(rx('hat|haben|hatte|hatten|wünscht|wünschen|schenkte|schenkten'));
    if (hat) {
      const before = st.text.slice(0, hat.index);
      const start = before.match(/^[\s|]*/)[0].length;
      const r = readNames(before.slice(start), names);
      if (r.names.length && !before.slice(start + r.len).replace(/[\s|]/g, '')) {
        subject = r.names;
        st.text = ' | ' + st.text.slice(start + r.len);
      }
    }
    if (has('wünscht|wünschen|wünsche|wunsch')) { out.kind = 'idea'; out.wish = true; }
    else if (has('idee|geschenkidee|könnte|könnten')) out.kind = 'idea';
    else if (gotIt) out.kind = 'received';
    else if (gave) {
      if (subject.length) out.kind = subject.every(isFamily) && !has('mir|uns') ? 'given' : 'received';
      else if (has('ich|wir|verschenkt')) out.kind = 'given';
    } else if (out.kind !== 'idea' && has('von') && has('für')) {
      // „Von uns für Inge“ ist verschenkt, „Von Inge für Paul“ erhalten
      if (has('von (?:mir|uns)')) out.kind = 'given';
      else if (kind !== 'given') out.kind = 'received';
    } else if (kind !== 'idea' && has('von (?:mir|uns)')) out.kind = 'given';

    const ichHatte = has('ich'), wirHatten = has('wir');
    const giver = () => {
      if (take(st, rx('von (?:mir)'))) return [me];
      if (take(st, rx('von (?:uns)'))) return [house];
      return takeNames(st, 'von|vom', names);
    };
    if (out.kind === 'idea') {
      out.to = subject.length ? subject : takeNames(st, 'für|von|an', names);
      if (!out.to.length && out.wish && ichHatte) out.to = [me];
      if (!out.to.length && out.wish && wirHatten) out.to = [house];
    } else {
      const giving = gave && !gotIt;
      out.from = giving && subject.length ? subject : giver();
      if (giving && !out.from.length) out.from = wirHatten ? [house] : ichHatte ? [me] : [];
      if (!giving && subject.length) out.to = subject;
      if (!out.to.length) out.to = takeNames(st, 'für|an', names);
      if (!out.to.length && giving) {
        if (has('mir') ) out.to = [me];
        else if (has('uns')) out.to = [house];
        else out.to = takeNames(st, '(?:hat|habe|haben|hatte|hatten|schenkte|schenkten)(?:\\s+(?:ich|wir))?(?:\\s*\\|)*', names);
      }
      if (!out.to.length && (gotIt || take(st, rx('für mich|für uns')))) out.to = ichHatte || /für mich/i.test(raw) ? [me] : wirHatten || /für uns/i.test(raw) ? [house] : [];
    }
    // genannter, noch nicht zugeordneter Familienname („zu Paulas Geburtstag“)
    if (!out.to.length) out.to = takeNames(st, 'zu', names);
    if (!out.to.length) {
      const hit = (n) => st.text.match(new RegExp(`\\s${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:['’]?s|['’])\\s+\\|`, 'i'));
      const g = names.find(hit); // „Paulas Geburtstag“
      if (g) { out.to = [g]; st.text = st.text.replace(hit(g)[0], ' | '); }
    }
    out.from = out.from.filter(Boolean); out.to = out.to.filter(Boolean);

    /* Rest = Geschenk */
    out.gift = st.text.replace(VERBS, ' | ').split(/\s*[|;:!?]\s*|\s*[.,](?=\s|$)\s*/).map((seg) => {
      let w = seg.trim().split(/\s+/).filter(Boolean);
      while (w.length && EDGE.test(w[0])) w.shift();
      while (w.length && EDGE.test(w[w.length - 1])) w.pop();
      return w.join(' ');
    }).filter((x) => x.length > 1).map((x, i) => (i ? x : cap(x))).join(', ');
    return out;
  }

  /* ---------- Spracherkennung ---------- */
  function listen({ onInterim, onEnd, onError }) {
    let last = '', done = false;
    if (native) { // Mac-App: Brücke zu Apple Speech
      window.__gbSpeech = (type, text) => {
        if (done) return;
        if (type === 'text') { last = text; onInterim?.(text); }
        if (type === 'end') { done = true; onEnd?.(last); }
        if (type === 'error') { done = true; onError?.(text); }
      };
      native.postMessage('start');
      return { stop: () => native.postMessage('stop'), abort: () => { done = true; native.postMessage('abort'); } };
    }
    const r = new SR();
    r.lang = 'de-DE';
    r.interimResults = true;
    r.continuous = false;
    r.onresult = (e) => { last = Array.from(e.results).map((x) => x[0].transcript).join(' ').replace(/\s+/g, ' ').trim(); onInterim?.(last); };
    r.onerror = (e) => { if (!done && e.error !== 'aborted') { done = true; onError?.(e.error); } };
    r.onend = () => { if (!done) { done = true; onEnd?.(last); } };
    r.start();
    return r;
  }

  return { supported: () => Boolean(native || SR), parse, listen };
})();
