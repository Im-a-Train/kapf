// Bestenliste der Minigames (Server: /api/highscores). Nach einem Spiel, das für die
// Top 10 reicht, erscheint ein Formular; der Name ist freiwillig.
const $ = (sel) => document.querySelector(sel);
const form = $('#hs-form');
const nameInput = $('#hs-name');
const msg = $('#hs-msg');
const listEl = $('#hs-list');
const TOP = 10;

const UNITS = {
  downhill: (s) => `${s} m`,
  tent: (s) => `${s} Pkt`,
  pong: (s) => `5:${5 - s}`,
};
const TITLES = { downhill: '⛷️ Downhill', tent: '⛺ Zelt bauen', pong: '🏓 Pong' };

let lists = null;
let current = 'downhill';
let pending = null; // { game, score }

const remembered = {
  get: () => { try { return localStorage.getItem('kapf-hs-name') ?? ''; } catch { return ''; } },
  set: (v) => { try { localStorage.setItem('kapf-hs-name', v); } catch {} },
};

async function load() {
  try {
    const res = await fetch('/api/highscores');
    if (res.ok) lists = await res.json();
  } catch {}
  render();
}

function render(highlightId) {
  $('#hs-game').textContent = TITLES[current] ?? '';
  const list = lists?.[current];
  if (!list) {
    listEl.replaceChildren(li('', 'Bestelischte isch grad nid erreichbar.'));
    return;
  }
  if (!list.length) {
    listEl.replaceChildren(li('', 'No niemer. Bis du dr Erscht!'));
    return;
  }
  listEl.replaceChildren(...list.map((e) => {
    const item = document.createElement('li');
    if (e.id === highlightId) item.className = 'me';
    const name = document.createElement('span');
    name.className = e.name ? 'hs-name' : 'hs-name anon';
    name.textContent = e.name || 'Anonym';
    const score = document.createElement('b');
    score.textContent = UNITS[current](e.score);
    item.append(name, score);
    return item;
  }));
}
const li = (cls, text) => Object.assign(document.createElement('li'), { className: `hs-empty ${cls}`, textContent: text });

// Würde diese Punktzahl in die Top 10 kommen? (Gleichstand: der ältere Eintrag bleibt vorne)
function placeFor(game, score) {
  const list = lists?.[game] ?? [];
  const pos = list.filter((e) => e.score >= score).length;
  return pos < TOP ? pos + 1 : null;
}

export function showGame(game) {
  current = game;
  render();
}

export function offer(game, score) {
  if (!lists || score < 1) return;
  const place = placeFor(game, score);
  if (!place) return;
  pending = { game, score };
  msg.textContent = `${TITLES[game]}: Platz ${place} mit ${UNITS[game](score)}! Wosch di iitrage?`;
  nameInput.value = remembered.get();
  form.hidden = false;
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!pending) return;
  const name = nameInput.value.trim();
  remembered.set(name);
  const btn = form.querySelector('button[type="submit"]');
  btn.disabled = true;
  try {
    const res = await fetch('/api/highscores', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...pending, name }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      msg.textContent = data.error ?? 'Hett nid klappet. Nomal probiere?';
      return;
    }
    lists[pending.game] = data.list;
    current = pending.game;
    pending = null;
    form.hidden = true;
    render(data.entry?.id);
    if (!data.rank) msg.textContent = 'Öpper isch schnäller gsi – knapp nid id Lischte cho.';
  } catch {
    msg.textContent = 'Kei Verbindig. Nomal probiere?';
  } finally {
    btn.disabled = false;
  }
});

$('#hs-skip').addEventListener('click', () => {
  pending = null;
  form.hidden = true;
});

load();
// Ab und zu neu laden, damit man sieht, wenn öpper anders besser isch
setInterval(() => { if (document.visibilityState === 'visible' && form.hidden) load(); }, 60_000);
