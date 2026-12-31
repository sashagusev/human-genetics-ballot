// Human genetics ballot: blind voting on model-proposed research questions,
// with standings by model.
//
// Two ways to vote:
//   head to head - pick the better of two questions in the same broad area from
//                  two different models (ranked with a Bradley-Terry model)
//   solo         - thumbs up / down on one question at a time
//
// Every voter has one ballot, and everyone can read all of them, so the
// standings can set your results beside everyone else's:
//   ballots/<voter id>   {votes: {<questionId>: {v: 1 | -1, t: ms}},
//                         duels: {<idA>__<idB>: {w: "a" | "b" | "tie", t: ms}}}   (ids sorted, a < b)
// An entry set to null was undone. Where the ballot can't be saved online
// (a local preview, a signed-out or view-only visitor) it stays in localStorage.
//
// Inside claude.ai the ballots live in the artifact's own database. Hosted
// anywhere else, they live in the Supabase project named in config.json
// (set up with hosting/supabase.sql); with config.json left empty, votes stay
// in the browser.

const SEED = 20270101;      // fixed, so the solo order survives a reload
const UNLOCK = 10;          // solo votes needed before their standings open
const UNLOCK_DUELS = 15;    // head-to-head choices needed before their standings open
const DUEL_GOAL = 150;      // length of the head-to-head strip
const EASE = "cubic-bezier(.2,.8,.2,1)";
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const ms = (n) => (reduceMotion ? 0 : n);

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const wait = (n) => new Promise((r) => setTimeout(r, n));
const pct = (x) => Math.round(x * 100) + "%";
const shortLabel = (label) => label.replace(/^Claude /, "").replace(/ \(high\)$/, "");

const THUMB = {
  up: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 9V5a3 3 0 0 0-3-3l-4 9v11h11.28a2 2 0 0 0 2-1.7l1.38-9a2 2 0 0 0-2-2.3zM7 22H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3"/></svg>',
  down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 15v4a3 3 0 0 0 3 3l4-9V2H5.72a2 2 0 0 0-2 1.7l-1.38 9a2 2 0 0 0 2 2.3zm7-13h2.67A2.31 2.31 0 0 1 22 4v7a2.31 2.31 0 0 1-2.33 2H17"/></svg>',
};

// The two kinds of saved decision. parse() checks a stored entry and returns
// the form used in memory (or null); pack() is what gets stored.
const KINDS = {
  votes: {
    ls: "hgb.votes.v1",
    parse: (id, d) => (d && (d.v === 1 || d.v === -1) ? { v: d.v, t: Number(d.t) || 0 } : null),
    pack: (x) => ({ v: x.v, t: x.t }),
  },
  duels: {
    ls: "hgb.duels.v1",
    parse: (key, d) => {
      const [a, b, extra] = key.split("__");
      return d && a && b && extra === undefined && ["a", "b", "tie"].includes(d.w) ? { a, b, w: d.w, t: Number(d.t) || 0 } : null;
    },
    pack: (x) => ({ w: x.w, t: x.t }),
  },
};

const state = {
  questions: [],
  order: [],        // solo order, shuffled once with SEED
  byId: {},
  themes: {},       // theme -> questions
  votes: {},        // mine: questionId -> {v, t}
  duels: {},        // mine: pairKey -> {a, b, w, t}
  others: { duels: [], duelVoters: 0, votes: [], soloVoters: 0 },   // everyone else's ballots, pooled
  skipped: [],      // solo: ids set aside this session
  history: [],      // solo: ids voted this session, for undo
  duelHistory: [],  // head to head: {key, left, right} decided this session, for undo
  current: null,    // solo: question on screen
  pair: null,       // head to head: {left, right} question ids on screen
  details: false,   // head to head: show "why it matters" and "path to an answer"
  view: "duel",
  sortBy: "mine",   // standings: order the figures by "mine" or by everyone else's ("others") ranking
  peek: false,      // standings: a visitor without enough votes asked to see everyone else's results
  prompt: "",       // the survey prompt, shown on the About page
  ready: false,
  note: "",         // a storage problem, shown in the strip
  info: "",         // how votes are being saved, shown there when there is no problem
};
const store = {
  backend: null,              // where ballots live (see artifactBackend); null = nowhere online
  local: false,               // my own ballot is kept in this browser, not online
  exists: null,               // does my ballot exist online yet? null = not known
  chain: Promise.resolve(),   // one write at a time
  inflight: {},               // "kind/id" -> writes on their way
  replacing: false,           // a whole-ballot replace (an erase) is on its way
  othersKey: "",
  importTried: false,         // looked once for votes kept in this browser to save online
};
const ui = {};
let busy = false;
let lastT = 0;
const stamp = () => (lastT = Math.max(Date.now(), lastT + 1));

/* ---------- Storage ---------- */

// A backend keeps one ballot per voter and lets every voter read them all:
//   me                              my voter id, or null if I can't have a ballot here
//   privacy                         a sentence or two for the page on who can see the votes
//   subscribe(onBallots, onError)   call onBallots({id: ballot}, definitive) now and on every change
//   merge(patch)                    merge {kind: {id: entry | null}} into my ballot; reject with
//                                   {code: "invalid_argument"} if it doesn't exist or I may not write
//   replace(ballot)                 create or overwrite my whole ballot (same rejection if I may not write)
//   refresh()                       optional: fetch everyone's ballots again
// There are two: the artifact's own database, and a Supabase project for a copy hosted elsewhere.
async function artifactBackend() {
  const use = (name) => (window.claude?.use ? Promise.race([window.claude.use(name), wait(10000).then(() => null)]) : null);
  const [db, user] = await Promise.all([use("db"), use("user")]);
  if (!db) return null;
  const me = user ? await user.id() : null;
  const mine = me ? db.doc("ballots/" + me) : null;
  return {
    me,
    privacy: "Your votes are saved under an anonymous id and pooled into the \"everyone else\" figures that other voters see. No names are stored with them, but the page's owner and other voters' browsers can read each ballot, and the owner can usually see who has opened the page.",
    subscribe: (onBallots, onError) => db.collection("ballots").onSnapshot(
      (snap) => onBallots(Object.fromEntries(snap.docs.map((d) => [d.id, d.data()])), !snap.metadata.fromCache),
      onError,
    ),
    merge: (patch) => mine.update(patch),
    replace: (ballot) => mine.set(ballot),
  };
}

// A Supabase project (see hosting/supabase.sql). There are no accounts: this
// browser makes a random secret once and keeps it, the ballot's id is the
// SHA-256 of the secret, and the database only lets the holder of a secret
// write that ballot. Everyone's ballots are fetched on load and again when the
// standings are opened.
async function supabaseBackend(config) {
  if (!globalThis.crypto?.subtle) return null;   // needs https (or localhost)
  const base = String(config.supabaseUrl).replace(/\/+$/, "") + "/rest/v1";
  const key = String(config.supabaseKey);
  // A publishable key goes in `apikey` alone; an older JWT-style anon key is also sent as a bearer token.
  const headers = { apikey: key, "Content-Type": "application/json", ...(key.startsWith("eyJ") ? { Authorization: "Bearer " + key } : {}) };
  const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  const SECRET = "hgb.voter.v1";
  let secret = null;
  try { secret = localStorage.getItem(SECRET); } catch { /* private mode */ }
  if (!secret || !/^[0-9a-f]{64}$/.test(secret)) {
    secret = hex(crypto.getRandomValues(new Uint8Array(32)));
    try { localStorage.setItem(SECRET, secret); } catch { /* kept for this visit only */ }
  }
  const me = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret))));
  const request = async (path, init) => {
    const res = await fetch(base + path, { headers, ...init });
    if (!res.ok) throw { code: "unavailable", message: "HTTP " + res.status };
    return res.json();
  };
  let mine;           // my ballot as last stored; undefined until the first load, null if there is none
  let listener = null, loading = null, loadedAt = 0;
  const load = () => (loading ||= request("/ballots?select=id,data")
    .then((rows) => {
      const ballots = Object.fromEntries(rows.map((r) => [r.id, r.data]));
      // After the first load my own copy is the newer one: a fetch can pass a write on the way.
      if (mine === undefined) mine = ballots[me] || null;
      else if (mine) ballots[me] = mine; else delete ballots[me];
      loadedAt = Date.now();
      listener?.(ballots, true);
    })
    .finally(() => { loading = null; }));
  const store = async (ballot) => {
    await request("/rpc/save_ballot", { method: "POST", body: JSON.stringify({ secret, ballot }) });
    mine = ballot;
  };
  return {
    me,
    privacy: "Your votes are saved under a random id kept in this browser and pooled into the \"everyone else\" figures that other voters see. No name or account is stored with them, but anyone with the link can read every ballot. Clearing this site's data in your browser cuts you off from your ballot.",
    subscribe: (onBallots, onError) => { listener = onBallots; load().catch(onError); },
    refresh: () => { if (Date.now() - loadedAt > 15000) load().catch(() => {}); },
    merge: async (patch) => {
      if (mine === undefined) await load();
      const next = { votes: { ...mine?.votes }, duels: { ...mine?.duels } };
      for (const [kind, entries] of Object.entries(patch)) {
        for (const [id, entry] of Object.entries(entries)) {
          if (entry === null) delete next[kind][id]; else next[kind][id] = entry;
        }
      }
      await store(next);
    },
    replace: store,
  };
}

// Inside claude.ai use the artifact's database; anywhere else, whatever config.json names.
async function pickBackend() {
  if (window.claude?.use) return artifactBackend();
  const config = await fetch("config.json").then((r) => (r.ok ? r.json() : null)).catch(() => null);
  return config?.supabaseUrl && config?.supabaseKey ? supabaseBackend(config).catch(() => null) : null;
}

function readLocal(kind) {
  try { return JSON.parse(localStorage.getItem(KINDS[kind].ls)) || {}; } catch { return {}; }
}
function writeLocal(kind) {
  try { localStorage.setItem(KINDS[kind].ls, JSON.stringify(state[kind])); } catch { /* private mode */ }
}
// Keep my ballot in this browser from now on. Other people's ballots are still read online.
function useLocal(note) {
  store.local = true;
  for (const kind of Object.keys(KINDS)) { state[kind] = { ...readLocal(kind), ...state[kind] }; writeLocal(kind); }
  state.note = note;
  state.info = "";
}
const savesOnline = () => !!store.backend?.me && !store.local;

function parseBallot(data) {
  const out = { votes: {}, duels: {} };
  for (const kind of Object.keys(KINDS)) {
    const entries = data && data[kind] && typeof data[kind] === "object" ? data[kind] : {};
    for (const [id, d] of Object.entries(entries)) {
      const value = KINDS[kind].parse(id, d);
      if (value) out[kind][id] = value;
    }
  }
  return out;
}

// Pool everyone else's ballots. Each choice counts once, whoever made it.
function setOthers(ballots) {
  const others = { duels: [], duelVoters: 0, votes: [], soloVoters: 0 };
  for (const ballot of ballots) {
    const duels = Object.values(ballot.duels), votes = Object.entries(ballot.votes);
    if (duels.length) others.duelVoters += 1;
    if (votes.length) others.soloVoters += 1;
    for (const d of duels) others.duels.push({ a: d.a, b: d.b, w: d.w });
    for (const [id, x] of votes) others.votes.push({ id, v: x.v });
  }
  const key = JSON.stringify(others);
  if (key === store.othersKey) return;
  store.othersKey = key;
  state.others = others;
  if (state.view === "standings") refresh();
}

async function connect() {
  const backend = await pickBackend();
  if (!backend) return useLocal("Votes are saved in this browser only.");
  store.backend = backend;
  if (backend.me) state.info = "Your votes are saved and pooled with other voters'.";
  else useLocal("You aren't signed in as a voter here, so your votes stay in this browser.");
  // Resolves once the ballots have arrived (or after 10 s without them).
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      state.note = "Saved votes can't be reached yet. This may be out of date.";
      refresh();
      resolve();
    }, 10000);
    backend.subscribe(
      (ballots, definitive) => {
        const mine = backend.me && ballots[backend.me] ? parseBallot(ballots[backend.me]) : null;
        if (definitive) {
          clearTimeout(timer);
          if (state.note.startsWith("Saved votes can't be reached")) state.note = "";
          store.exists = !!mine;
        } else if (mine) store.exists = true;
        setOthers(Object.entries(ballots).filter(([id]) => id !== backend.me).map(([, data]) => parseBallot(data)));
        // Votes cast here before they could be saved online (while view-only, say) become my ballot.
        if (definitive && savesOnline() && !mine && !store.importTried) {
          store.importTried = true;
          const kept = Object.fromEntries(Object.keys(KINDS).map((kind) => [kind, readLocal(kind)]));
          if (Object.values(kept).some((entries) => Object.keys(entries).length)) {
            for (const kind of Object.keys(KINDS)) state[kind] = { ...kept[kind], ...state[kind] };
            persistAll(true);
          }
        }
        if (savesOnline() && (definitive || mine)) {
          for (const kind of Object.keys(KINDS)) applyRemote(kind, mine ? mine[kind] : {});
        }
        if (definitive || Object.keys(ballots).length) resolve();
      },
      () => {
        clearTimeout(timer);
        if (savesOnline()) useLocal("Votes can't be saved online right now. New votes stay in this browser.");
        refresh();
        resolve();
      },
    );
  });
}

// Take my stored ballot as the truth, except where a write of mine is still on its way.
function applyRemote(kind, remote) {
  if (store.replacing) return;
  const next = { ...remote };
  for (const path of Object.keys(store.inflight)) {
    if (!store.inflight[path] || !path.startsWith(kind + "/")) continue;
    const id = path.slice(kind.length + 1);
    if (state[kind][id]) next[id] = state[kind][id]; else delete next[id];
  }
  if (JSON.stringify(next) === JSON.stringify(state[kind])) return refreshNote();
  state[kind] = next;
  refresh();
}

// Write a patch to my ballot, creating the ballot on the first vote.
async function save(patch) {
  if (!savesOnline()) return;
  const refused = (e) => e?.code === "invalid_argument";
  try {
    if (store.exists !== false) {
      try { await store.backend.merge(patch); store.exists = true; return; }
      catch (e) { if (store.exists || !refused(e)) throw e; }   // not known to exist: it may need creating
    }
    await store.backend.replace({ votes: {}, duels: {}, ...patch });
    store.exists = true;
  } catch (e) {
    if (refused(e) && !store.exists) useLocal("You have view-only access here, so your votes stay in this browser.");
    else state.note = "A vote could not be saved. Check your connection, then vote on it again.";
    refreshNote();
  }
}

// Save (or, after an undo, clear) one decision.
function persist(kind, id) {
  if (!savesOnline()) return writeLocal(kind);
  const value = state[kind][id];
  const path = kind + "/" + id;
  store.inflight[path] = (store.inflight[path] || 0) + 1;
  store.chain = store.chain
    .then(() => save({ [kind]: { [id]: value ? KINDS[kind].pack(value) : null } }))
    .finally(() => { store.inflight[path] -= 1; });
  return store.chain;
}

// Store my whole ballot as it now stands: after an erase, or (importing) when
// votes kept in this browser are saved online for the first time.
function persistAll(importing) {
  if (!savesOnline()) { Object.keys(KINDS).forEach(writeLocal); return Promise.resolve(); }
  const pack = (kind) => Object.fromEntries(Object.entries(state[kind]).map(([id, x]) => [id, KINDS[kind].pack(x)]));
  store.replacing = true;
  store.chain = store.chain
    .then(() => store.backend.replace({ votes: pack("votes"), duels: pack("duels") }))
    .then(() => { store.exists = true; })
    .catch((e) => {
      if (importing) {
        useLocal(e?.code === "invalid_argument"
          ? "You have view-only access here, so your votes stay in this browser."
          : "Votes can't be saved online right now. New votes stay in this browser.");
      } else state.note = "The erase could not be saved. Check your connection and try again.";
      refreshNote();
    })
    .finally(() => { store.replacing = false; });
  return store.chain;
}

/* ---------- Derived data ---------- */

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffled(list, rand) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const voted = () => state.order.filter((q) => state.votes[q.id]);
const chronological = () => voted().sort((a, b) => state.votes[a.id].t - state.votes[b.id].t || (a.id < b.id ? -1 : 1));
const pairKey = (x, y) => (x < y ? x + "__" + y : y + "__" + x);

// Decided pairs whose two questions are both still on the ballot, oldest first.
function duelList() {
  return Object.entries(state.duels)
    .filter(([, d]) => state.byId[d.a] && state.byId[d.b])
    .map(([key, d]) => ({ key, ...d }))
    .sort((x, y) => x.t - y.t || (x.key < y.key ? -1 : 1));
}

function nextQuestion() {
  const open = state.order.filter((q) => !state.votes[q.id]);
  if (!open.length) return null;
  const fresh = open.find((q) => !state.skipped.includes(q.id));
  if (fresh) return fresh;
  return state.byId[state.skipped.find((id) => !state.votes[id])] || open[0];
}

// Next head-to-head pair: start from the question seen least, then give it the
// least-seen partner in the same broad area (q.theme) from a different model.
// Among equally seen partners, prefer one on a different topic, so the two
// questions are not near-duplicates, then a model this one has met least.
// Sides are random.
function nextPair() {
  const seen = {}, met = {};
  for (const d of duelList()) {
    seen[d.a] = (seen[d.a] || 0) + 1;
    seen[d.b] = (seen[d.b] || 0) + 1;
    const mk = pairKey(state.byId[d.a].model, state.byId[d.b].model);
    met[mk] = (met[mk] || 0) + 1;
  }
  const order = shuffled(state.questions, Math.random).sort((x, y) => (seen[x.id] || 0) - (seen[y.id] || 0));
  for (const a of order) {
    const partners = (state.themes[a.theme] || [])
      .filter((b) => b.model !== a.model && !state.duels[pairKey(a.id, b.id)])
      .map((b) => [(seen[b.id] || 0) * 1000 + (b.topic === a.topic ? 500 : 0) + (met[pairKey(a.model, b.model)] || 0) + Math.random(), b])
      .sort((x, y) => x[0] - y[0]);
    if (!partners.length) continue;
    const b = partners[0][1];
    return Math.random() < 0.5 ? { left: a.id, right: b.id } : { left: b.id, right: a.id };
  }
  return null;
}

function wilson(up, n) {
  if (!n) return [0, 0];
  const z = 1.96, p = up / n, d = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, mid - half), Math.min(1, mid + half)];
}

const myVotes = () => Object.entries(state.votes).map(([id, x]) => ({ id, v: x.v }));

// Thumbs-up share per model over a set of solo votes [{id, v}]: mine by default.
function thumbRows(entries = myVotes()) {
  const rows = new Map();
  for (const q of state.questions) {
    if (!rows.has(q.model)) rows.set(q.model, { model: q.model, label: q.label, up: 0, n: 0, runs: {} });
  }
  for (const e of entries) {
    const q = state.byId[e.id];
    if (!q) continue;
    const row = rows.get(q.model);
    const run = (row.runs[q.run] ||= { up: 0, n: 0 });
    row.n += 1; run.n += 1;
    if (e.v > 0) { row.up += 1; run.up += 1; }
  }
  // Order by a share pulled toward 50% (one imaginary up, one down) so a model
  // with a single lucky vote does not top the table. The raw share is what's shown.
  return [...rows.values()]
    .map((r) => ({ ...r, rate: r.n ? r.up / r.n : -1, score: r.n ? (r.up + 1) / (r.n + 2) : -1, ci: wilson(r.up, r.n) }))
    .sort((a, b) => b.score - a.score || b.n - a.n);
}

function rankRows() {
  const rows = Array.from({ length: 10 }, (_, i) => ({ rank: i + 1, up: 0, n: 0 }));
  for (const q of voted()) {
    const row = rows[q.rank - 1];
    if (!row) continue;
    row.n += 1;
    if (state.votes[q.id].v > 0) row.up += 1;
  }
  return rows;
}

// Bradley-Terry strengths by the MM algorithm. W[i][j] is how many pairs model
// i won against model j (a tie adds a half to both). Every model also plays one
// drawn game against a fixed average opponent of strength 1, which keeps the
// fit finite and anchors the scale: strength / (strength + 1) is the chance of
// beating an average model's question.
function fitBT(W, k) {
  const wins = W.map((row) => 0.5 + row.reduce((sum, x) => sum + x, 0));
  let p = new Array(k).fill(1);
  for (let iter = 0; iter < 60; iter++) {
    p = p.map((pi, i) => {
      let denom = 1 / (pi + 1);
      for (let j = 0; j < k; j++) {
        const n = W[i][j] + W[j][i];
        if (n) denom += n / (pi + p[j]);
      }
      return wins[i] / denom;
    });
  }
  return p.map((pi) => pi / (pi + 1));
}
function winTable(games, k) {
  const W = Array.from({ length: k }, () => new Array(k).fill(0));
  for (const g of games) { W[g.i][g.j] += g.s; W[g.j][g.i] += 1 - g.s; }
  return W;
}

// Model standings from a list of head-to-head choices [{a, b, w}]: mine by default.
function duelStandings(list = duelList()) {
  const models = [...new Map(state.questions.map((q) => [q.model, q.label]))].map(([model, label]) => ({ model, label }));
  const index = Object.fromEntries(models.map((m, i) => [m.model, i]));
  const k = models.length;
  const games = list.map((d) => ({
    i: index[state.byId[d.a].model],
    j: index[state.byId[d.b].model],
    s: d.w === "a" ? 1 : d.w === "b" ? 0 : 0.5,
  }));
  const score = fitBT(winTable(games, k), k);

  // 95% intervals by resampling the choices. Seeded, so they don't jitter between redraws.
  const rand = mulberry32(SEED), B = games.length ? 300 : 0;
  const boots = [];
  for (let b = 0; b < B; b++) boots.push(fitBT(winTable(games.map(() => games[Math.floor(rand() * games.length)]), k), k));
  const quantile = (values, q) => values.sort((x, y) => x - y)[Math.min(values.length - 1, Math.floor(q * values.length))];

  const grid = models.map(() => new Array(k).fill(0));   // grid[i][j]: pairs i won over j
  const rows = models.map((m, i) => ({ ...m, i, score: score[i], win: 0, loss: 0, tie: 0, ci: [0, 1] }));
  for (const g of games) {
    if (g.s === 0.5) { rows[g.i].tie += 1; rows[g.j].tie += 1; continue; }
    const [w, l] = g.s === 1 ? [g.i, g.j] : [g.j, g.i];
    rows[w].win += 1; rows[l].loss += 1; grid[w][l] += 1;
  }
  for (const r of rows) {
    r.n = r.win + r.loss + r.tie;
    if (B) r.ci = [quantile(boots.map((s) => s[r.i]), 0.025), quantile(boots.map((s) => s[r.i]), 0.975)];
  }
  rows.sort((a, b) => (b.n > 0) - (a.n > 0) || b.score - a.score);
  const [a, b] = rows;
  const ahead = B && b ? boots.filter((s) => s[a.i] > s[b.i]).length / B : 0;   // share of resamples where the leader stays ahead

  // Per-question records, and how often the model's own higher-ranked question won.
  const record = {};
  let rankAgree = 0, rankDecided = 0;
  for (const d of list) {
    const ra = (record[d.a] ||= { win: 0, loss: 0, tie: 0 }), rb = (record[d.b] ||= { win: 0, loss: 0, tie: 0 });
    if (d.w === "tie") { ra.tie += 1; rb.tie += 1; continue; }
    const [w, l] = d.w === "a" ? [d.a, d.b] : [d.b, d.a];
    record[w].win += 1; record[l].loss += 1;
    if (state.byId[w].rank !== state.byId[l].rank) {
      rankDecided += 1;
      if (state.byId[w].rank < state.byId[l].rank) rankAgree += 1;
    }
  }
  return { list, rows, grid, ahead, record, rankAgree, rankDecided };
}

// Spearman rank correlation of two equally long lists of scores.
function rankCorrelation(xs, ys) {
  const ranks = (v) => { const order = v.map((x, i) => [x, i]).sort((p, q) => p[0] - q[0]); const r = []; order.forEach(([, i], pos) => { r[i] = pos; }); return r; };
  const rx = ranks(xs), ry = ranks(ys), n = xs.length, mean = (n - 1) / 2;
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) { num += (rx[i] - mean) * (ry[i] - mean); dx += (rx[i] - mean) ** 2; dy += (ry[i] - mean) ** 2; }
  return dx && dy ? num / Math.sqrt(dx * dy) : 0;
}

/* ---------- Strip ---------- */

// The strip shows the kind of voting on screen: solo votes in the solo view, head to head elsewhere.
// holdId: leave that decision's tick flat until its dot lands.
function renderStrip(holdId) {
  const thumbs = state.view === "vote";
  const entries = thumbs
    ? chronological().map((q) => ({ id: q.id, v: state.votes[q.id].v > 0 ? "up" : "down" }))
    : duelList().map((d) => ({ id: d.key, v: d.w === "tie" ? "tie" : "pick" }));
  const size = thumbs ? state.order.length : Math.max(DUEL_GOAL, Math.ceil(entries.length / 50) * 50);

  const ticks = $("#ticks");
  if (!ui.slots || ui.slots.length !== size) {
    ticks.style.setProperty("--n", size);
    ticks.replaceChildren(...Array.from({ length: size }, (_, i) => {
      const slot = el("div", "slot");
      slot.style.setProperty("--i", i);
      slot.append(el("i"));
      return slot;
    }));
    ui.slots = [...ticks.children];
  }
  ui.slots.forEach((slot, i) => {
    const entry = entries[i];
    slot.dataset.v = entry ? entry.v : "";
    slot.classList.toggle("on", !!entry && entry.id !== holdId);
  });

  const part = (cls, n, word) => { const s = el("span", cls); s.append(el("b", "", String(n)), " " + word); return s; };
  const count = (v) => entries.filter((e) => e.v === v).length;
  $("#strip-title").textContent = thumbs ? "Solo" : "Head to head";
  $("#tally").replaceChildren(...(thumbs
    ? [part("u", count("up"), "up"), part("d", count("down"), "down"), part("left", size - entries.length, "to go")]
    : [part("", count("pick"), "chosen"), part("", count("tie"), "too close"), part("left", Math.max(0, DUEL_GOAL - entries.length), "to goal")]));
  refreshNote();
}
function refreshNote() { $("#strip-note").textContent = state.note || state.info; }

// A dot leaves `from` and lands on the strip slot at `index`, which then grows its tick.
function flyDot(from, index, color, rise, stillThere) {
  const slot = ui.slots[index];
  const land = () => { if (stillThere()) slot?.classList.add("on"); };
  const start = from?.getBoundingClientRect();
  if (reduceMotion || !slot || !start) return land();
  const to = slot.getBoundingClientRect();
  const sx = start.left + start.width / 2, sy = start.top + start.height / 2;
  const ex = to.left + to.width / 2, ey = to.top + to.height / 2 + rise;
  const cx = (sx + ex) / 2 + (ex - sx) * 0.1, cy = Math.min(sy, ey) - 90;
  const dot = el("div", "fly");
  dot.style.background = color;
  dot.style.offsetPath = `path("M ${sx} ${sy} Q ${cx} ${cy} ${ex} ${ey}")`;
  document.body.append(dot);
  dot.animate(
    [{ offsetDistance: "0%", transform: "scale(1.5)" }, { offsetDistance: "100%", transform: "scale(.35)" }],
    { duration: 560, easing: "cubic-bezier(.45,0,.2,1)" },
  ).finished.finally(() => { dot.remove(); land(); });
}

function ripple() {
  const ticks = $("#ticks");
  ticks.classList.add("ripple");
  setTimeout(() => ticks.classList.remove("ripple"), 1700);
}
function announce(text, unlocked) {
  if (ui.milestone && text) { ui.milestone.textContent = text; ui.milestone.classList.remove("show"); void ui.milestone.offsetWidth; ui.milestone.classList.add("show"); }
  if (unlocked) {
    const tab = $('.tabs a[data-view="standings"]');
    tab.classList.add("unlocked");
    setTimeout(() => tab.classList.remove("unlocked"), 2600);
  }
  ripple();
}

/* ---------- Shared card pieces ---------- */

function button(cls, key, label, icon) {
  const b = el("button", cls);
  b.type = "button";
  if (icon) b.insertAdjacentHTML("beforeend", icon);
  b.append(el("span", "", label));
  if (key) b.append(el("kbd", "", key));
  return b;
}

// A title whose words rise one after another. offset delays the whole title.
function risingTitle(tag, text, offset = 0) {
  const title = el(tag, "title");
  text.split(/\s+/).forEach((word, i) => {
    const outer = el("span", "w");
    const inner = el("span", "", word);
    inner.style.setProperty("--i", i + offset);
    outer.append(inner);
    title.append(outer, " ");
  });
  return title;
}

function notesList(q, delay) {
  const notes = el("dl", "notes rise");
  notes.style.setProperty("--d", delay + "ms");
  for (const [label, text] of [["Why it matters", q.why_it_matters], ["Path to an answer", q.path_to_answer]]) {
    const group = el("div");
    group.append(el("dt", "", label), el("dd", "", text));
    notes.append(group);
  }
  return notes;
}

/* ---------- Head-to-head view ---------- */

function buildDuelView() {
  const view = el("section", "duel");
  view.classList.toggle("details", state.details);
  // The row above the pair is empty while voting: it holds milestone messages, and a label once every pair is judged.
  const kickerRow = el("div", "kicker-row");
  ui.duelKicker = el("p", "kicker", "Head to head complete");
  ui.milestone = el("span", "kicker milestone");
  kickerRow.append(ui.duelKicker, ui.milestone);

  ui.sides = { left: el("article", "side left"), right: el("article", "side right") };
  ui.pairBox = el("div", "pair");
  ui.pairBox.setAttribute("aria-live", "polite");
  const versus = el("div", "versus");
  versus.setAttribute("aria-hidden", "true");
  ui.pairBox.append(ui.sides.left, versus, ui.sides.right);
  // Each side is the button: click or tap anywhere on it, or focus it and press Enter.
  for (const [side, node] of Object.entries(ui.sides)) {
    node.tabIndex = 0;
    node.setAttribute("role", "button");
    let down = null;
    node.addEventListener("pointerdown", (e) => { down = { x: e.clientX, y: e.clientY }; });
    node.addEventListener("click", (e) => {
      // A drag across the text is a selection, not a choice.
      const dragged = down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6;
      if (dragged || !getSelection()?.isCollapsed) return;
      decide(side);
    });
    node.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      decide(side);
    });
  }

  ui.tie = button("quiet", "↓", "Too close to call");
  ui.detailsBtn = button("quiet", "D", "");
  ui.duelUndo = button("quiet", "U", "Undo");
  ui.duelControls = el("div", "controls wide");
  ui.duelControls.append(ui.tie, ui.detailsBtn, el("span", "spacer"), ui.duelUndo);
  ui.tie.addEventListener("click", () => decide("tie"));
  ui.detailsBtn.addEventListener("click", toggleDetails);
  ui.duelUndo.addEventListener("click", undoDuel);

  ui.duelView = view;
  view.append(kickerRow, ui.pairBox, ui.duelControls);
  syncDetailsLabel();
  return view;
}

function syncDetailsLabel() {
  ui.detailsBtn.firstChild.textContent = state.details ? "Hide reasoning" : "Show reasoning";
  ui.detailsBtn.setAttribute("aria-pressed", String(state.details));
}
function toggleDetails() {
  state.details = !state.details;
  ui.duelView.classList.toggle("details", state.details);
  syncDetailsLabel();
}

function fillSide(side, q, offset) {
  const node = ui.sides[side];
  node.classList.remove("won", "lost");
  const question = el("p", "question rise", q.question);
  question.style.setProperty("--d", 140 + offset * 26 + "ms");
  const hint = el("div", "pick rise");   // the arrow key that chooses this side; "Tap to choose" on touch screens
  hint.style.setProperty("--d", 220 + offset * 26 + "ms");
  hint.setAttribute("aria-hidden", "true");
  hint.append(el("kbd", "", side === "left" ? "←" : "→"));
  node.setAttribute("aria-label", "Choose: " + q.title);
  // Four rows shared by both sides (title, question, key hint, reasoning), so they line up.
  node.replaceChildren(risingTitle("h2", q.title, offset), question, hint, notesList(q, 0));
  ui["pick-" + side] = hint;
}

function showPair(force) {
  const usable = (p) => p && state.byId[p.left] && state.byId[p.right] && !state.duels[pairKey(p.left, p.right)];
  state.pair = force || (usable(state.pair) ? state.pair : nextPair());
  const n = duelList().length;
  ui.duelUndo.disabled = !state.duelHistory.length;
  ui.duelKicker.hidden = !!state.pair;
  ui.tie.hidden = ui.detailsBtn.hidden = !state.pair;
  if (!state.pair) {
    const link = el("a", "text-link", "See the standings");
    link.href = "#standings";
    const p = el("p", "question rise");
    p.append(`You have judged every pair on offer, ${n} in all. `, link, ".");
    ui.pairBox.replaceChildren(p);
    return;
  }
  fillSide("left", state.byId[state.pair.left], 0);
  fillSide("right", state.byId[state.pair.right], 4);
}

// choice: "left" | "right" | "tie"
async function decide(choice) {
  const pair = state.pair;
  if (!pair || busy || state.view !== "duel") return;
  busy = true;
  const key = pairKey(pair.left, pair.right);
  const [a, b] = pair.left < pair.right ? [pair.left, pair.right] : [pair.right, pair.left];
  const winner = choice === "tie" ? null : pair[choice];
  state.duels[key] = { a, b, w: winner === null ? "tie" : winner === a ? "a" : "b", t: stamp() };
  state.duelHistory.push({ key, ...pair });
  state.pair = null;
  persist("duels", key);

  const n = duelList().length;
  renderStrip(key);
  const origin = choice === "tie" ? ui.tie : ui["pick-" + choice];
  flyDot(origin, n - 1, choice === "tie" ? "var(--muted)" : "var(--ink)", choice === "tie" ? 0 : -7, () => !!state.duels[key]);

  const fade = (node, dy, delay) => node.animate(
    [{ opacity: 1, transform: "none" }, { opacity: 0, transform: `translateY(${dy}px)` }],
    { duration: ms(220), delay: ms(delay), easing: "cubic-bezier(.4,0,1,1)", fill: "forwards" },
  );
  let anims;
  if (choice === "tie") {
    anims = [fade(ui.sides.left, 18, 0), fade(ui.sides.right, 18, 0)];
  } else {
    const other = choice === "left" ? "right" : "left";
    ui.sides[choice].classList.add("won");
    ui.sides[other].classList.add("lost");
    anims = [fade(ui.sides[other], 22, 0), fade(ui.sides[choice], -16, 170)];
  }
  await Promise.all(anims.map((x) => x.finished.catch(() => {})));
  showPair();
  anims.forEach((x) => x.cancel());
  if (n === UNLOCK_DUELS) announce("Standings are open", true);
  else if (n === DUEL_GOAL) announce("Goal reached. Keep going if you like", false);
  else if (n % 25 === 0) announce(`${n} pairs judged`, false);
  busy = false;
}

function undoDuel() {
  if (busy || state.view !== "duel") return;
  const last = state.duelHistory.pop();
  if (!last) return;
  if (state.duels[last.key]) { delete state.duels[last.key]; persist("duels", last.key); }
  renderStrip();
  showPair({ left: last.left, right: last.right });
}

/* ---------- Solo view (one question, thumbs up or down) ---------- */

function buildVoteView() {
  const view = el("section", "vote");
  ui.card = el("article", "card");
  ui.card.setAttribute("aria-live", "polite");

  ui.down = button("vote-btn down", "←", "Thumbs down", THUMB.down);
  ui.up = button("vote-btn up", "→", "Thumbs up", THUMB.up);
  ui.skip = button("quiet", "S", "Skip for now");
  ui.undo = button("quiet", "U", "Undo");
  ui.controls = el("div", "controls");
  ui.controls.append(ui.down, ui.up, el("span", "spacer"), ui.skip, ui.undo);

  ui.down.addEventListener("click", () => castVote(-1));
  ui.up.addEventListener("click", () => castVote(1));
  ui.skip.addEventListener("click", skip);
  ui.undo.addEventListener("click", undo);
  enableDrag(ui.card);

  view.append(ui.card, ui.controls);
  return view;
}

// from: -1 / 1 slides the card in from that side (used by undo); 0 rises in place.
function fillCard(q, from = 0) {
  const total = state.order.length;
  ui.card.style.transform = "";
  setLean(0);
  ui.undo.disabled = !state.history.length;

  if (!q) {
    const link = el("a", "text-link", "See the standings");
    link.href = "#standings";
    const p = el("p", "question rise");
    p.style.setProperty("--d", "120ms");
    p.append("Every question has a vote. ", link, ".");
    ui.card.replaceChildren(el("p", "kicker rise", "Ballot complete"), el("h1", "title rise", `All ${total} judged.`), p);
    ui.down.hidden = ui.up.hidden = ui.skip.hidden = true;
    return;
  }
  ui.down.hidden = ui.up.hidden = ui.skip.hidden = false;

  const kickerRow = el("div", "kicker-row rise");
  ui.milestone = el("span", "kicker milestone");
  kickerRow.append(ui.milestone);   // empty unless a milestone message is showing
  const question = el("p", "question rise", q.question);
  question.style.setProperty("--d", "140ms");

  ui.card.replaceChildren(kickerRow, risingTitle("h1", q.title), question, notesList(q, 230));
  if (from) {
    ui.card.animate(
      [{ transform: `translateX(${from * 140}px) rotate(${from * 3}deg)`, opacity: 0 }, { transform: "none", opacity: 1 }],
      { duration: ms(420), easing: EASE },
    );
  }
}

function showCurrent(forceId, from = 0) {
  state.current = forceId ? state.byId[forceId] : nextQuestion();
  fillCard(state.current, from);
}

// dir: 1 right, -1 left, 0 straight down (skip / undo).
async function exitCard(dir) {
  const start = ui.card.style.transform || "none";
  const end = dir ? `translateX(${dir * 190}px) rotate(${dir * 5}deg)` : "translateY(26px)";
  const anim = ui.card.animate(
    [{ transform: start, opacity: 1 }, { transform: end, opacity: 0 }],
    { duration: ms(230), easing: "cubic-bezier(.4,0,1,1)", fill: "forwards" },
  );
  await anim.finished.catch(() => {});
  return anim;
}

function setLean(x) {
  const lean = Math.max(-1, Math.min(1, x));
  ui.up?.style.setProperty("--tint", Math.round(Math.max(lean, 0) * 100) + "%");
  ui.down?.style.setProperty("--tint", Math.round(Math.max(-lean, 0) * 100) + "%");
}

async function castVote(v) {
  const q = state.current;
  if (!q || busy || state.view !== "vote") return;
  busy = true;
  state.votes[q.id] = { v, t: stamp() };
  state.history.push(q.id);
  state.skipped = state.skipped.filter((id) => id !== q.id);
  persist("votes", q.id);

  const n = voted().length;
  const pressed = v > 0 ? ui.up : ui.down;
  pressed.classList.add("hot");
  renderStrip(q.id);
  flyDot(pressed, n - 1, `var(--${v > 0 ? "up" : "down"})`, v > 0 ? -7 : 7, () => !!state.votes[q.id]);
  const anim = await exitCard(v);
  pressed.classList.remove("hot");
  showCurrent();
  anim.cancel();
  const total = state.order.length;
  if (n === UNLOCK) announce("Standings are open", true);
  else if (n % 10 === 0 && n < total) announce(n * 2 === total ? "Halfway" : total - n === 10 ? "Ten to go" : `${n} judged`, false);
  busy = false;
}

async function skip() {
  const q = state.current;
  if (!q || busy || state.view !== "vote") return;
  busy = true;
  state.skipped = [...state.skipped.filter((id) => id !== q.id), q.id];
  const anim = await exitCard(0);
  showCurrent();
  anim.cancel();
  busy = false;
}

async function undo() {
  if (busy || state.view !== "vote") return;
  const id = state.history.pop();
  if (!id) return;
  const vote = state.votes[id];
  busy = true;
  if (vote) { delete state.votes[id]; persist("votes", id); }
  renderStrip();
  const anim = await exitCard(0);
  showCurrent(id, vote ? vote.v : 0);
  anim.cancel();
  busy = false;
}

function enableDrag(card) {
  let start = null, dx = 0, dragging = false;
  card.addEventListener("pointerdown", (e) => {
    if (busy || e.button || !state.current) return;
    start = { x: e.clientX, y: e.clientY, id: e.pointerId };
    dx = 0; dragging = false;
  });
  card.addEventListener("pointermove", (e) => {
    if (!start || e.pointerId !== start.id) return;
    dx = e.clientX - start.x;
    if (!dragging) {
      if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(e.clientY - start.y)) return;
      dragging = true;
      card.setPointerCapture(e.pointerId);
      card.classList.add("dragging");
      getSelection()?.removeAllRanges();
    }
    card.style.transform = `translateX(${dx}px) rotate(${dx / 50}deg)`;
    setLean(dx / 130);
  });
  const end = (e) => {
    if (!start || e.pointerId !== start.id) return;
    const was = dragging;
    start = null; dragging = false;
    card.classList.remove("dragging");
    if (!was) return;
    if (e.type === "pointerup" && Math.abs(dx) > 120) return castVote(dx > 0 ? 1 : -1);
    const from = card.style.transform;
    card.style.transform = "";
    setLean(0);
    card.animate([{ transform: from }, { transform: "none" }], { duration: ms(320), easing: EASE });
  };
  card.addEventListener("pointerup", end);
  card.addEventListener("pointercancel", end);
}

/* ---------- Standings ---------- */

function countUp(node, to, animate) {
  if (!animate || reduceMotion) { node.textContent = to + "%"; return; }
  const t0 = performance.now();
  const step = (now) => {
    const k = Math.min(1, (now - t0) / 900);
    node.textContent = Math.round(to * (1 - Math.pow(1 - k, 3))) + "%";
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// rows: [{key, label, x, lo, hi, runs: [x], small, empty, lead, other: {x, lo, hi}}] with x, lo, hi on 0-1.
// The row marked `lead` is the leader, or else the first non-empty row. `other` is everyone
// else's value for the same model, drawn as an open circle on a second line. `cls` "theirs"
// draws the main series as open circles too, for a chart of everyone else alone.
function dotChart(rows, animate, cls = "") {
  const paired = rows.some((r) => r.other);
  const chart = el("div", "mchart" + (paired ? " paired" : "") + (cls ? " " + cls : ""));
  const axis = el("div", "mrow axis");
  const axisTrack = el("div", "track");
  [0, 25, 50, 75, 100].forEach((x) => {
    const tick = el("span", "", x === 100 ? "100%" : String(x));
    tick.style.left = x + "%";
    axisTrack.append(tick);
  });
  axis.append(el("div"), axisTrack, el("div"));
  chart.append(axis);
  const mark = (cls, vars) => {
    const node = el("i", cls);
    for (const [name, value] of Object.entries(vars)) node.style.setProperty("--" + name, (value * 100).toFixed(1));
    return node;
  };
  const leader = rows.find((r) => r.lead) || rows.find((r) => !r.empty);
  rows.forEach((r, i) => {
    const row = el("div", "mrow" + (r === leader ? " lead" : "") + (r.empty ? " empty" : ""));
    if (r.key) row.dataset.key = r.key;
    row.style.setProperty("--delay", i * 90 + "ms");
    const track = el("div", "track");
    const val = el("div", "mval");
    if (r.empty) {
      val.append(el("span", "", "No votes yet"));
    } else {
      track.append(mark("ci", { lo: r.lo, hi: r.hi }));
      for (const x of r.runs || []) track.append(mark("run", { x }));
      track.append(mark("dot", { x: r.x }));
      const big = el("b");
      countUp(big, Math.round(r.x * 100), animate);
      val.append(big, el("span", "", r.small));
    }
    if (r.other) {
      track.append(mark("ci other", { lo: r.other.lo, hi: r.other.hi }), mark("dot other", { x: r.other.x }));
      val.append(el("span", "theirs", "others " + pct(r.other.x)));
    }
    row.append(el("div", "mname", r.label), track, val);
    chart.append(row);
  });
  return chart;
}

// The key for a two-series chart, with who "everyone else" is. alone: a chart of everyone else only.
function legend(voters, n, noun, alone) {
  const p = el("p", "legend");
  const item = (cls, text) => { const span = el("span"); span.append(el("i", "key " + cls), text); return span; };
  if (!alone) p.append(item("you", "You"));
  p.append(item("other", `Everyone else: ${voters} ${voters === 1 ? "voter" : "voters"}, ${n} ${noun}`));
  return p;
}

// Choose whose ranking orders the figures. One setting for the whole page; the rows slide to their new places.
function sorter() {
  const box = el("div", "sorter");
  const seg = el("span", "seg");
  for (const [value, text] of [["mine", "Your ranking"], ["others", "Everyone else's"]]) {
    const b = el("button", "", text);
    b.type = "button";
    b.setAttribute("aria-pressed", String(state.sortBy === value));
    b.addEventListener("click", () => {
      if (state.sortBy === value) return;
      const before = new Map([...document.querySelectorAll(".mrow[data-key]")].map((n) => [n.dataset.key, n.getBoundingClientRect().top]));
      state.sortBy = value;
      refresh();
      if (reduceMotion) return;
      document.querySelectorAll(".mrow[data-key]").forEach((n) => {
        const dy = before.get(n.dataset.key) - n.getBoundingClientRect().top;
        if (dy) n.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], { duration: 520, easing: EASE });
      });
    });
    seg.append(b);
  }
  box.append(el("span", "", "Order by"), seg);
  return box;
}
// The legend and the ordering control on one line above a two-series chart.
function tools(...parts) {
  const row = el("div", "fig-tools");
  row.append(...parts);
  return row;
}

// Who beat whom: st.grid read in the given order of models (rows of any standings; the index i is shared).
function matrix(st, order) {
  const wrap = el("div", "matrix-wrap");
  const table = el("table", "matrix");
  const head = el("tr");
  head.append(el("th", "", ""));
  order.forEach((c) => head.append(el("th", "", shortLabel(c.label))));
  table.append(head);
  order.forEach((r) => {
    const tr = el("tr");
    tr.append(el("th", "", shortLabel(r.label)));
    order.forEach((c) => {
      if (r.i === c.i) return tr.append(el("td", "self", "·"));
      const won = st.grid[r.i][c.i], lost = st.grid[c.i][r.i];
      tr.append(el("td", won > lost ? "ahead" : won < lost ? "behind" : "", won + lost ? `${won}–${lost}` : ""));
    });
    table.append(tr);
  });
  wrap.append(table);
  return wrap;
}

// The questions with the best head-to-head records in a set of standings.
function bestQuestions(record, limit) {
  const best = Object.entries(record)
    .map(([id, r]) => ({ q: state.byId[id], ...r }))
    .filter((r) => r.win > 0)
    .sort((x, y) => (y.win - y.loss) - (x.win - x.loss) || y.win - x.win)
    .slice(0, limit);
  if (!best.length) return null;
  const list = el("ol", "ledger");
  for (const r of best) {
    const li = el("li");
    const body = el("div");
    body.append(el("span", "l-title", r.q.title), el("span", "l-meta", `${r.q.label} · run ${r.q.run} · its No. ${r.q.rank} · ${r.q.topic}`));
    li.append(el("span", "record", `${r.win}–${r.loss}`), body);
    list.append(li);
  }
  return list;
}

function figure(title, ...parts) {
  const fig = el("figure");
  fig.append(el("div", "fig-title", title), ...parts.filter(Boolean));
  return fig;
}
const note = (text, lede) => el("p", "fig-note" + (lede ? " lede" : ""), text);

// s: my standings. o: everyone else's, or null when nobody else has voted.
function duelFigures(s, o, animate) {
  const out = [];
  const theirs = o && Object.fromEntries(o.rows.map((r) => [r.model, r]));
  const mineByModel = Object.fromEntries(s.rows.map((r) => [r.model, r]));
  const byOthers = !!o && state.sortBy === "others";
  const order = byOthers ? o.rows.map((r) => mineByModel[r.model]) : s.rows;
  let compare = null;
  if (o) {
    const both = s.rows.filter((r) => r.n && theirs[r.model].n);
    const leader = o.rows[0];
    compare = `Among everyone else, ${leader.label} leads.` +
      (o.list.length >= UNLOCK_DUELS && both.length >= 4
        ? ` Across the ${both.length} models you have both judged, your ranking and theirs have a rank correlation of ${rankCorrelation(both.map((r) => r.score), both.map((r) => theirs[r.model].score)).toFixed(2)} (1 is the same order, 0 unrelated, -1 reversed).`
        : " They have not made enough choices yet for a fair comparison of rankings.");
  }
  out.push(figure(
    "Chance each model's question beats an average rival in the same area",
    o ? tools(legend(state.others.duelVoters, o.list.length, "choices"), sorter()) : null,
    compare ? note(compare, true) : null,
    dotChart(order.map((r) => ({
      key: "duel:" + r.model, label: r.label, empty: !r.n, lead: r === s.rows[0] && r.n > 0, x: r.score, lo: r.ci[0], hi: r.ci[1],
      small: `${r.win}–${r.loss}` + (r.tie ? `, ${r.tie} tied` : ""),
      other: theirs && theirs[r.model].n ? { x: theirs[r.model].score, lo: theirs[r.model].ci[0], hi: theirs[r.model].ci[1] } : null,
    })), animate),
    note("Strengths from a Bradley-Terry model fitted to the choices, with ties counted as half a win each. Lines are 95% intervals from resampling the choices. Under each share is the model's record in your choices: pairs won–lost. Every model is also given one drawn pair against an average opponent, which steadies the estimates early on." +
      (o ? " Everyone else's choices are pooled, so a person who has made more choices counts for more. The model named in blue leads your ranking, whichever order is shown." : " Nobody else has voted yet; their results will appear here beside yours.")),
  ));

  // Who beat whom: mine, then everyone else's, both in the order chosen above
  const cells = "Each cell is the row model's record against the column model: pairs won–lost, ties left out.";
  const ordered = o ? ` Models are in the order of ${byOthers ? "everyone else's" : "your"} ranking.` : "";
  out.push(figure("Who beat whom in your choices", matrix(s, order), note(cells + ordered)));
  if (o) out.push(figure("Who beat whom among everyone else", matrix(o, order), note(`The same table for the ${o.list.length} pooled choices of everyone else.` + ordered)));

  // Best individual questions: mine, then everyone else's
  const mine = bestQuestions(s.record, 12);
  if (mine) {
    const agree = s.rankDecided
      ? note(`When two questions carried different ranks from their own models, you picked the higher-ranked one in ${s.rankAgree} of ${s.rankDecided} pairs (${pct(s.rankAgree / s.rankDecided)}).`, true)
      : null;
    out.push(figure("Questions with the best records in your choices", agree, mine, buildReset("duels", s.list.length, "head-to-head choices")));
  }
  const others = o && bestQuestions(o.record, 8);
  if (others) out.push(figure("Questions with the best records among everyone else", others));
  return out;
}

function thumbFigures(done, animate) {
  const rows = thumbRows();
  const pooled = state.others.votes.filter((e) => state.byId[e.id]);
  const theirs = pooled.length ? Object.fromEntries(thumbRows(pooled).map((r) => [r.model, r])) : null;
  const leader = rows.find((r) => r.n);
  const order = theirs && state.sortBy === "others"
    ? thumbRows(pooled).map((t) => rows.find((r) => r.model === t.model))
    : rows;
  const fig1 = figure(
    "Share of each model's questions given a thumbs-up",
    theirs ? tools(legend(state.others.soloVoters, pooled.length, "votes"), sorter()) : null,
    dotChart(order.map((r) => ({
      key: "solo:" + r.model, label: r.label, empty: !r.n, lead: r === leader, x: r.rate, lo: r.ci[0], hi: r.ci[1],
      runs: theirs ? [] : Object.values(r.runs).map((run) => run.up / run.n), small: `${r.up} of ${r.n}`,
      other: theirs && theirs[r.model].n ? { x: theirs[r.model].rate, lo: theirs[r.model].ci[0], hi: theirs[r.model].ci[1] } : null,
    })), animate),
    note("Circles are the share across all of a model's questions judged; lines are 95% Wilson intervals. Models with few votes are ranked as if they had one extra thumbs-up and one extra thumbs-down." +
      (theirs ? " Everyone else's votes are pooled." : " Small open circles are a model's separate runs of the same prompt. Nobody else has cast solo votes yet.")),
  );

  const ranks = rankRows();
  const rchart = el("div", "rchart");
  ranks.forEach((r, i) => {
    const col = el("div", "rcol");
    col.style.setProperty("--delay", 200 + i * 50 + "ms");
    const wrap = el("div", "rbar-wrap");
    const bar = el("div", "rbar");
    bar.style.setProperty("--h", r.n ? Math.round((r.up / r.n) * 100) : 0);
    wrap.append(el("em", "", r.n ? pct(r.up / r.n) : "–"), bar);
    col.append(wrap, el("span", "", String(r.rank)));
    rchart.append(col);
  });
  const sum = (list) => list.reduce((acc, r) => ({ up: acc.up + r.up, n: acc.n + r.n }), { up: 0, n: 0 });
  const top = sum(ranks.slice(0, 3)), bottom = sum(ranks.slice(7));
  const fig2 = figure(
    "Thumbs-up share by the rank each model gave its own question",
    top.n && bottom.n ? note(`You gave a thumbs-up to ${pct(top.up / top.n)} of the questions models ranked in their own top three, and to ${pct(bottom.up / bottom.n)} of those they ranked eighth to tenth.`, true) : null,
    rchart,
    note("All models pooled. Bars that fall from left to right mean your taste follows theirs."),
  );

  const ledger = el("ol", "ledger");
  for (const q of [...done].reverse()) {
    const li = el("li");
    const isUp = state.votes[q.id].v > 0;
    const mark = el("button", "mark " + (isUp ? "up" : "down"));
    mark.type = "button";
    mark.setAttribute("aria-label", isUp ? "Thumbs up. Change to thumbs down" : "Thumbs down. Change to thumbs up");
    mark.title = "Change this vote";
    mark.insertAdjacentHTML("beforeend", isUp ? THUMB.up : THUMB.down);
    mark.addEventListener("click", () => {
      state.votes[q.id] = { v: isUp ? -1 : 1, t: state.votes[q.id].t };
      persist("votes", q.id);
      refresh();
    });
    const body = el("div");
    body.append(el("span", "l-title", q.title), el("span", "l-meta", `${q.label} · run ${q.run} · its No. ${q.rank}`));
    li.append(mark, body);
    ledger.append(li);
  }
  const fig3 = figure("Every solo vote, with the model revealed", note("Most recent first. Select a thumb to change that vote."), ledger, buildReset("votes", done.length, "solo votes"));
  return [fig1, fig2, fig3];
}

// Everyone else's results on their own, for a visitor who has not voted enough to have standings.
// The lists of single questions are left out: they would show which model wrote which question.
function othersOnly(view, o, pooled, own, animate) {
  const solo = pooled.length ? thumbRows(pooled) : null;
  if (o) {
    const [a, b] = o.rows;
    const settled = o.ahead >= 0.95;
    const voters = state.others.duelVoters;
    view.append(
      el("p", "kicker", `Everyone else's standings after ${o.list.length} head-to-head choices`),
      el("h1", "title headline", settled ? `Other voters like ${a.label} most.` : `${a.label} leads among other voters, but it isn't settled.`),
      el("p", "dek",
        `${voters} other ${voters === 1 ? "voter has" : "voters have"} made these choices. ${a.label}'s questions won ${a.win} of the ${a.win + a.loss} pairs decided for or against them.` +
        (b && b.n ? ` ${b.label} is next with ${b.win} of ${b.win + b.loss}.` : "") +
        (settled ? "" : ` ${a.label} stays ahead in ${pct(o.ahead)} of resampled ballots; 95% would settle it.`)),
      own,
      figure(
        "Chance each model's question beats an average rival in the same area",
        legend(voters, o.list.length, "choices", true),
        dotChart(o.rows.map((r) => ({
          key: "duel:" + r.model, label: r.label, empty: !r.n, x: r.score, lo: r.ci[0], hi: r.ci[1],
          small: `${r.win}–${r.loss}` + (r.tie ? `, ${r.tie} tied` : ""),
        })), animate, "theirs"),
        note("Strengths from a Bradley-Terry model fitted to the pooled choices, with ties counted as half a win each. Lines are 95% intervals from resampling the choices. Under each share is the model's record: pairs won–lost. A person who has made more choices counts for more."),
      ),
      figure("Who beat whom among everyone else", matrix(o, o.rows), note("Each cell is the row model's record against the column model: pairs won–lost, ties left out.")),
    );
  }
  if (solo) {
    const voters = state.others.soloVoters;
    const [a, b] = solo.filter((r) => r.n);
    if (o) {
      view.append(el("h2", "section-head", "Solo votes"));
    } else {
      view.append(
        el("p", "kicker", `Everyone else's standings after ${pooled.length} solo votes`),
        el("h1", "title headline", b ? `${a.label} leads among other voters on solo votes.` : `Only ${a.label} has votes so far.`),
        el("p", "dek", `${a.label} earned a thumbs-up on ${a.up} of ${a.n} questions judged.` + (b ? ` ${b.label} is next with ${b.up} of ${b.n}.` : "")),
        own,
      );
    }
    view.append(figure(
      "Share of each model's questions given a thumbs-up",
      legend(voters, pooled.length, "votes", true),
      dotChart(solo.map((r) => ({
        key: "solo:" + r.model, label: r.label, empty: !r.n, x: r.rate, lo: r.ci[0], hi: r.ci[1], small: `${r.up} of ${r.n}`,
      })), animate, "theirs"),
      note("Circles are the share across all of a model's questions judged; lines are 95% Wilson intervals. Everyone else's votes are pooled."),
    ));
  }
}

function buildStandings(animate) {
  const view = el("section", "standings");
  const thumbsDone = chronological();
  const s = duelStandings();
  const theirDuels = state.others.duels.filter((d) => state.byId[d.a] && state.byId[d.b]);
  const o = theirDuels.length ? duelStandings(theirDuels) : null;
  const haveDuels = s.list.length >= UNLOCK_DUELS, haveThumbs = thumbsDone.length >= UNLOCK;

  if (!haveDuels && !haveThumbs) {
    const pooled = state.others.votes.filter((e) => state.byId[e.id]);
    const back = el("a", "text-link", "Back to head to head");
    back.href = "#head-to-head";
    const soFar = `So far: ${s.list.length} pairs and ${thumbsDone.length} solo votes. `;
    if (state.peek && (o || pooled.length)) {
      const own = el("p", "dek");
      own.append(`Your own results will appear beside theirs once you have judged ${UNLOCK_DUELS} pairs head to head or cast ${UNLOCK} solo votes. ${soFar}`, back, ".");
      othersOnly(view, o, pooled, own, animate);
    } else {
      const p = el("p", "dek");
      p.append(`Judge ${UNLOCK_DUELS} pairs head to head, or cast ${UNLOCK} solo votes, to open the standings. ${soFar}`, back, ".");
      view.append(el("p", "kicker", "Standings"), el("h1", "title headline", "Not enough votes yet."), p);
      const more = el("p", "dek");
      if (o || pooled.length) {
        const voters = Math.max(state.others.duelVoters, state.others.soloVoters);
        const peek = el("a", "peek-link", "See the results from everyone else");
        peek.href = "#standings/everyone";
        more.append(peek, `${voters} ${voters === 1 ? "person has" : "people have"} voted so far. Model names are shown there, so vote first if you want to judge blind.`);
      } else if (store.backend) {
        more.append("Nobody else has voted yet.");
      }
      if (more.childNodes.length) view.append(more);
    }
    const settle = () => view.classList.add("in");
    if (animate && !reduceMotion) requestAnimationFrame(() => requestAnimationFrame(settle)); else settle();
    return view;
  }

  if (haveDuels) {
    const [a, b] = s.rows;
    const settled = s.ahead >= 0.95;
    const head = settled ? `You like ${a.label} most.` : `${a.label} leads, but it isn't settled.`;
    const dek =
      `${a.label}'s questions won ${a.win} of the ${a.win + a.loss} pairs you decided for or against them. ` +
      `${b.label} is next with ${b.win} of ${b.win + b.loss}. ` +
      (settled ? "" : `${a.label} stays ahead in ${pct(s.ahead)} of resampled ballots; 95% would settle it.`);
    view.append(
      el("p", "kicker", `Standings after ${s.list.length} head-to-head choices`),
      el("h1", "title headline", head),
      el("p", "dek", dek),
      el("p", "dek", "Each pair sets two models' questions from the same broad area against each other. Model names stay hidden while you vote."),
      ...duelFigures(s, o, animate),
    );
  }

  if (haveThumbs) {
    if (haveDuels) {
      view.append(el("h2", "section-head", "Solo votes"));
    } else {
      const rows = thumbRows().filter((r) => r.n);
      const [a, b] = rows;
      view.append(
        el("p", "kicker", `Standings after ${thumbsDone.length} solo votes`),
        el("h1", "title headline", b ? `${a.label} leads on solo votes.` : `Only ${a.label} has votes so far.`),
        el("p", "dek", b ? `${a.label} earned a thumbs-up on ${a.up} of ${a.n} questions judged so far. ${b.label} is next with ${b.up} of ${b.n}.` : ""),
        el("p", "dek", `Judge ${UNLOCK_DUELS} pairs head to head for a ranking with fewer hard calls. You have judged ${s.list.length}.`),
      );
    }
    view.append(...thumbFigures(thumbsDone, animate));
  }

  // Who can see what, since nothing else on the page says so.
  view.append(el("p", "fig-note storage-note", savesOnline()
    ? store.backend.privacy
    : "Your votes are kept in this browser only and are not part of anyone else's figures."));

  const settle = () => view.classList.add("in");
  if (animate && !reduceMotion) requestAnimationFrame(() => requestAnimationFrame(settle)); else settle();
  return view;
}

function buildReset(kind, n, noun) {
  const box = el("div", "reset");
  const ask = el("button", "", `Erase ${noun}`);
  ask.type = "button";
  ask.addEventListener("click", () => {
    const yes = el("button", "danger", `Erase all ${n} ${noun}`);
    const no = el("button", "", "Keep them");
    yes.type = no.type = "button";
    no.addEventListener("click", () => box.replaceChildren(ask));
    yes.addEventListener("click", async () => {
      box.replaceChildren("Erasing…");
      state[kind] = {};
      if (kind === "votes") { state.history = []; state.skipped = []; } else { state.duelHistory = []; state.pair = null; }
      await persistAll();
      refresh();
    });
    box.replaceChildren("This cannot be undone.", yes, no);
  });
  box.append(ask);
  return box;
}

/* ---------- About ---------- */

function buildAbout() {
  const view = el("section", "standings about");
  const models = [...new Set(state.questions.map((q) => q.label))];
  view.append(
    el("p", "kicker", "About"),
    el("h1", "title headline", `One prompt, ${models.length} models.`),
    el("p", "dek", "Each model was given the prompt below, word for word, three separate times. Their answers are the questions on this ballot."),
    el("pre", "prompt", state.prompt || "The prompt didn't load. Reload the page to try again."),
    note("Models: " + models.join(", ") + "."),
  );
  return view;
}

/* ---------- Routing and refresh ---------- */

const ROUTES = { "#standings": "standings", "#standings/everyone": "standings", "#about": "about", "#solo": "vote", "#thumbs": "vote", "#vote": "vote" };

function show(view, animate = true) {
  state.view = view;
  document.querySelectorAll(".tabs a").forEach((a) => {
    if (a.dataset.view === view) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  });
  const stage = $("#stage");
  const top = animate ? 0 : stage.scrollTop;
  if (view === "standings") {
    if (animate) store.backend?.refresh?.();
    const node = buildStandings(animate);
    if (animate) node.classList.add("stage-in");
    stage.replaceChildren(node);
  } else if (view === "about") {
    const node = buildAbout();
    if (animate) node.classList.add("stage-in");
    stage.replaceChildren(node);
  } else if (view === "vote") {
    stage.replaceChildren(buildVoteView());
    showCurrent();
  } else {
    stage.replaceChildren(buildDuelView());
    showPair();
  }
  stage.scrollTop = top;
  renderStrip();
}

function route() {
  state.peek = location.hash === "#standings/everyone";
  show(ROUTES[location.hash] || "duel");
}

// Something changed underneath the current view (a vote flipped in the ledger,
// an erase, or another device saved votes): redraw without replaying entrances.
function refresh() {
  if (!state.ready) return;
  renderStrip();
  if (state.view === "standings") return show("standings", false);
  if (state.view === "about" || busy) return;
  if (state.view === "vote") {
    if (!state.current || state.votes[state.current.id]) showCurrent();
    else ui.undo.disabled = !state.history.length;
  } else if (!state.pair || state.duels[pairKey(state.pair.left, state.pair.right)]) {
    showPair();
  }
}

document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
  const key = e.key.toLowerCase();
  if (state.view === "vote") {
    if (key === "arrowright" || key === "k") castVote(1);
    else if (key === "arrowleft" || key === "j") castVote(-1);
    else if (key === "s") skip();
    else if (key === "u" || key === "z") undo();
    else return;
  } else if (state.view === "duel") {
    if (key === "arrowleft" || key === "j") decide("left");
    else if (key === "arrowright" || key === "k") decide("right");
    else if (key === "arrowdown" || key === "t") decide("tie");
    else if (key === "d") toggleDetails();
    else if (key === "u" || key === "z") undoDuel();
    else return;
  } else return;
  e.preventDefault();
});

async function start(saved = {}) {
  if (saved.votes) state.votes = { ...saved.votes };
  if (saved.duels) state.duels = { ...saved.duels };
  if (Array.isArray(saved.skipped)) state.skipped = [...saved.skipped];
  if (saved.pair) state.pair = saved.pair;
  state.details = !!saved.details;
  try {
    const [questions, prompt] = await Promise.all([
      fetch("questions.json").then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); }),
      fetch("prompt.txt").then((r) => (r.ok ? r.text() : "")).catch(() => ""),
      connect(),
    ]);
    state.questions = questions;
    state.prompt = prompt.trim();
  } catch {
    $("#stage .title").textContent = "The questions didn't load.";
    $("#stage .kicker").textContent = "Reload the page to try again";
    $(".loading-rule")?.remove();
    return;
  }
  state.order = shuffled(state.questions, mulberry32(SEED));
  state.byId = Object.fromEntries(state.questions.map((q) => [q.id, q]));
  for (const q of state.questions) if (q.theme) (state.themes[q.theme] ||= []).push(q);
  lastT = Math.max(0, ...Object.values(state.votes).map((v) => v.t || 0), ...Object.values(state.duels).map((d) => d.t || 0));
  state.ready = true;
  route();
  addEventListener("hashchange", route);
  window.claude?.hot?.snapshot?.(() => ({
    votes: state.votes, duels: state.duels, skipped: state.skipped, pair: state.pair, details: state.details,
  }));
}

if (window.claude?.hot?.ready) window.claude.hot.ready((d) => start(d || {}));
else start(window.claude?.hot?.data ?? {});
