/* ==========================================================================
   content.js — load the content library and choose ONE result per ritual.

   Contract (see main.js)
     loadContent(url) → { pick({ intention, question }), commit(result), matchTags(question) }
       pick()   chooses a result. It never records anything, except that it
                recycles a pool that has been fully seen.
       commit() records the result as "seen" for this browser session.

   How a result is chosen (all knobs live in data/results.json → "algorithm")
     1. Understand  the question is matched, in memory only, against the keyword
                    lists to find Context Tags. Accented text is matched with its
                    accents (so "còn" is never "con", "vô" never "vợ"); text typed
                    WITHOUT accents is matched without them, ignoring very short,
                    ambiguous keywords.
     2. Narrow      if the question gave tags, only results sharing a tag are
                    considered (chosen topic or universal first; widened only if
                    fewer than minGate remain)
     3. Score       topic +topicWeight · universal +universalWeight · open mode
                    +openBaseWeight · +tagWeight per shared tag (max maxTagMatches);
                    the sum is raised to `sharpness`, so the closest results clearly win
     4. Unseen      results already shown this session are skipped; an exhausted pool
                    is recycled; never the same result twice in a row; same theme as
                    the previous one is damped
     5. Draw        weighted random among the top-K, using crypto.getRandomValues
                    (hold duration plays NO part: it only drives animation)
     6. Variety     with a topic chosen and nothing to match, a universal message with
                    probability universalChance; and, only when the user asked nothing,
                    a result from another topic with probability outsideTopicChance

   Privacy: the question is matched in memory and thrown away. Only result IDs
   and the last theme are kept, in sessionStorage (cleared when the tab closes).
   ========================================================================== */

/* ---------- Helpers ---------- */

// Vietnamese has two spellings for the same accent position (khỏe/khoẻ, hòa/hoà): unify to one.
const TONE_FIX = [['oà', 'òa'], ['oá', 'óa'], ['oả', 'ỏa'], ['oã', 'õa'], ['oạ', 'ọa'],
  ['oè', 'òe'], ['oé', 'óe'], ['oẻ', 'ỏe'], ['oẽ', 'õe'], ['oẹ', 'ọe'],
  ['uỳ', 'ùy'], ['uý', 'úy'], ['uỷ', 'ủy'], ['uỹ', 'ũy'], ['uỵ', 'ụy']];

/** Lowercase, keep accents, punctuation → spaces, padded for whole-word matching. */
function normAccent(s) {
  let t = String(s).toLowerCase().normalize('NFC');
  for (const [a, b] of TONE_FIX) t = t.split(a).join(b);
  return ` ${t.replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
}

/** Lowercase, strip accents (incl. đ), keep a-z0-9, padded. */
const normPlain = (s) =>
  ` ${String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, ' ').trim()} `;

const hasAccents = (s) => /[\u0300-\u036f]/.test(String(s).normalize('NFD')) || /đ/i.test(s);

function secureRandom() {
  const c = globalThis.crypto;
  if (c && c.getRandomValues) {
    const a = new Uint32Array(1);
    c.getRandomValues(a);
    return a[0] / 4294967296;
  }
  return Math.random();
}

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
}

function defaultStorage() {
  try {
    const s = globalThis.sessionStorage;
    s.setItem('wonderbook.probe', '1');
    s.removeItem('wonderbook.probe');
    return s;
  } catch {
    return memoryStorage(); // private mode / blocked storage: still works, just per page load
  }
}

function validate(data) {
  if (!data || !Array.isArray(data.results) || !data.results.length) throw new Error('results.json: no results');
  if (!data.algorithm) throw new Error('results.json: missing "algorithm"');
  const ids = new Set();
  for (const r of data.results) {
    if (!r.id || ids.has(r.id)) throw new Error(`results.json: missing or duplicate id "${r.id}"`);
    ids.add(r.id);
    for (const field of ['message', 'meaning', 'guidance']) {
      if (!r[field] || !r[field].vi || !r[field].en) throw new Error(`results.json: ${r.id}.${field} needs vi and en`);
    }
    for (const t of r.tags || []) {
      if (!data.keywords[t]) console.warn(`[content] ${r.id}: tag "${t}" has no keywords`);
    }
  }
}

/* ---------- Core (pure of the DOM, so it can be unit-tested in Node) ---------- */

export function createContent(data, { storage = defaultStorage(), random = secureRandom } = {}) {
  validate(data);
  const cfg = { sharpness: 2, minGate: 3, topK: 12, universalChance: 0.2, ...data.algorithm };
  const results = data.results;
  const byId = new Map(results.map((r) => [r.id, r]));
  const keywordIndex = Object.entries(data.keywords).map(([tag, words]) => [
    tag,
    [...(words.vi || []), ...(words.en || [])].map((w) => ({
      acc: normAccent(w), plain: normPlain(w), ascii: /^[\x00-\x7f]*$/.test(w),
    })),
  ]);

  /* --- session memory --- */
  let session = { seen: new Set(), lastTheme: null, lastId: null };
  try {
    const saved = JSON.parse(storage.getItem(cfg.sessionKey) || 'null');
    if (saved && Array.isArray(saved.seen)) {
      session = {
        seen: new Set(saved.seen.filter((id) => byId.has(id))),
        lastTheme: saved.lastTheme ?? null,
        lastId: byId.has(saved.lastId) ? saved.lastId : null,
      };
    }
  } catch { /* corrupt or unavailable: start fresh */ }

  const save = () => {
    try {
      storage.setItem(cfg.sessionKey, JSON.stringify({
        seen: [...session.seen], lastTheme: session.lastTheme, lastId: session.lastId,
      }));
    } catch { /* ignore */ }
  };

  /* --- Context Tags: question → set of tags --- */
  function matchTags(question) {
    const found = new Set();
    const raw = String(question || '');
    if (raw.trim() === '') return found;
    const accented = hasAccents(raw);
    const a = normAccent(raw);
    const p = normPlain(raw);
    for (const [tag, entries] of keywordIndex) {
      const hit = entries.some((e) => accented
        ? e.acc.trim() !== '' && a.includes(e.acc)
        : e.plain.trim() !== '' && (e.ascii || e.plain.trim().length > 3) && p.includes(e.plain));
      if (hit) found.add(tag);
    }
    return found;
  }

  /* --- weighted random --- */
  function weightedPick(items) {
    const total = items.reduce((s, x) => s + x.w, 0);
    let roll = random() * total;
    for (const x of items) { roll -= x.w; if (roll <= 0) return x.r; }
    return items[items.length - 1].r;
  }

  /* --- steps 4–5 over a scored candidate list --- */
  function choose(scored, poolIds) {
    let pool = scored.filter((x) => !session.seen.has(x.r.id));
    if (!pool.length) { // pool exhausted → recycle it
      poolIds.forEach((id) => session.seen.delete(id));
      pool = scored.slice();
    }
    if (pool.length > 1) pool = pool.filter((x) => x.r.id !== session.lastId); // never twice in a row

    pool = pool.map((x) => ({
      r: x.r,
      w: x.w * (x.r.theme === session.lastTheme ? cfg.sameThemeMultiplier : 1),
    }));

    pool = pool.map((x) => ({ ...x, j: random() })); // a random key per item makes ties fair
    pool.sort((a, b) => b.w - a.w || b.j - a.j);     // top-K by weight, ties broken randomly
    return weightedPick(pool.slice(0, cfg.topK));
  }

  /* --- public API --- */
  function pick({ intention, question } = {}) {
    const tags = matchTags(question);
    const asked = String(question || '').trim() !== '';
    const topicMode = data.topics.includes(intention);
    if (!topicMode && intention !== 'open') console.warn(`[content] unknown intention "${intention}", treating as open`);

    const baseWeight = (r) => {
      if (!topicMode) return cfg.openBaseWeight;
      if (r.topics.includes(intention)) return cfg.topicWeight;
      return r.universal ? cfg.universalWeight : 0;
    };
    const overlap = (r) => Math.min((r.tags || []).filter((t) => tags.has(t)).length, cfg.maxTagMatches);

    // A topic was chosen but the question gave nothing to match: now and then draw a universal message
    if (topicMode && !tags.size && random() < cfg.universalChance) {
      const uni = results.filter((r) => r.universal && !session.seen.has(r.id)).map((r) => ({ r, w: 1 }));
      if (uni.length) return choose(uni, uni.map((x) => x.r.id));
    }

    // Step 6: a surprise from another topic, only when nothing was asked
    if (topicMode && !asked && random() < cfg.outsideTopicChance) {
      const outside = results
        .filter((r) => !r.universal && !r.topics.includes(intention) && !session.seen.has(r.id))
        .map((r) => ({ r, w: 1 }));
      if (outside.length) return choose(outside, outside.map((x) => x.r.id));
    }

    // Steps 1–2: understand the question, then narrow to what shares a tag
    let cands = results.map((r) => ({ r, b: baseWeight(r), o: overlap(r) }));
    if (tags.size) {
      let strong = cands.filter((x) => x.o > 0 && x.b > 0);                   // shares a tag AND fits the topic
      if (strong.length < cfg.minGate) {
        strong = cands.filter((x) => x.o > 0).map((x) => ({ ...x, b: Math.max(x.b, 1) })); // widen to any topic
      }
      cands = strong.length >= cfg.minGate ? strong : cands.filter((x) => x.b > 0);
    } else if (topicMode) {
      cands = cands.filter((x) => x.b > 0);
    }

    // Step 3: score; sharpness makes the closest results clearly win
    const scored = cands.map((x) => ({ r: x.r, w: Math.pow(x.b + cfg.tagWeight * x.o, cfg.sharpness) }));
    return choose(scored, scored.map((x) => x.r.id));
  }

  function commit(result) {
    if (!result || !byId.has(result.id)) return;
    session.seen.add(result.id);
    session.lastTheme = result.theme;
    session.lastId = result.id;
    save();
  }

  return { pick, commit, matchTags };
}

/* ---------- Browser entry ---------- */

export async function loadContent(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return createContent(await res.json());
}
