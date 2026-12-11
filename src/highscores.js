// Bestenliste für die Minigames. Eine JSON-Datei neben den Anmeldungen,
// pro Spiel nur die besten TOP Einträge. Der Name ist freiwillig.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const TOP = 10;
// Plausible Höchstwerte, damit nicht jede:r 9'999'999 Punkte einträgt.
// Zelt: höchstens 10 Lagen, jede schmaler als die 20 breite Basis.
// Pong: Abstand zu Melu beim Sieg (5:0 = 5).
export const GAMES = {
  downhill: { max: 1_000_000 },
  tent: { max: 2000 },
  pong: { max: 5 },
};

export function validateScore(input) {
  const game = String(input?.game ?? '');
  const score = Number(input?.score);
  if (!GAMES[game]) return { error: 'Unbekanntes Spiel' };
  if (!Number.isInteger(score) || score < 1 || score > GAMES[game].max) return { error: 'Das glaubt dir niemand.' };
  // Steuerzeichen raus, Leerzeichen zusammenziehen, kurz halten
  const name = String(input?.name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20);
  return { data: { game, score, name } };
}

export function createHighscoreStore(file) {
  let doc = null;
  let queue = Promise.resolve();

  async function load() {
    if (doc) return doc;
    try {
      doc = JSON.parse(await readFile(file, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      doc = {};
    }
    for (const g of Object.keys(GAMES)) doc[g] ??= [];
    return doc;
  }

  function persist() {
    queue = queue.then(async () => {
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      await writeFile(tmp, JSON.stringify(doc, null, 2));
      await rename(tmp, file);
    });
    return queue;
  }

  // Höhere Punktzahl zuerst, bei Gleichstand wer zuerst da war.
  const rank = (a, b) => b.score - a.score || a.at.localeCompare(b.at);

  return {
    async list() {
      const d = await load();
      return Object.fromEntries(Object.keys(GAMES).map((g) => [g, d[g].map((e) => ({ ...e }))]));
    },
    // Gibt den Eintrag mit Rang zurück, oder rank: null, wenn es nicht für die Liste reicht.
    async add({ game, score, name }) {
      const d = await load();
      const entry = { id: randomUUID(), name, score, at: new Date().toISOString() };
      const list = [...d[game], entry].sort(rank).slice(0, TOP);
      const pos = list.indexOf(entry);
      if (pos === -1) return { entry, rank: null };
      d[game] = list;
      await persist();
      return { entry, rank: pos + 1 };
    },
    async remove(game, id) {
      const d = await load();
      if (!d[game]) return false;
      const before = d[game].length;
      d[game] = d[game].filter((e) => e.id !== id);
      if (d[game].length === before) return false;
      await persist();
      return true;
    },
  };
}
