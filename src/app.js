import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize as normPath, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAuth } from './auth.js';
import { createRiddles } from './riddles.js';
import { eventForInvite, toCsv, validateRegistration } from './registration.js';
import { toIcs } from './calendar.js';
import { validateScore } from './highscores.js';

const PUBLIC_DIR = resolve(fileURLToPath(new URL('../public', import.meta.url)));
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.gif': 'image/gif',
};

export function createApp({ event, riddles, store, planning, highscores, secret, adminPassword }) {
  const auth = createAuth({ secret, adminPassword });
  const riddleSet = createRiddles(riddles);
  const routes = [];
  const route = (method, path, handler) => {
    const keys = [];
    const re = new RegExp(`^${path.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)'))}$`);
    routes.push({ method, re, keys, handler });
  };
  const requireAdmin = (handler) => (ctx) =>
    auth.verifyAdminToken(ctx.cookies.admin) ? handler(ctx) : json(ctx.res, 401, { error: 'Nicht eingeloggt' });

  // --- Öffentlich -------------------------------------------------------
  // ?path=/brunch (oder ?invite=brunch) liefert das Event aus Sicht dieser Einladung (Texte, Zeiten, Plan)
  const inviteByPath = (path) => Object.keys(event.invites ?? {})
    .find((k) => event.invites[k].path.replace(/\/$/, '') === String(path).replace(/\/$/, ''));
  route('GET', '/api/event', ({ res, url }) => {
    const q = url.searchParams;
    if (!q.has('invite') && !q.has('path')) return json(res, 200, event);
    return json(res, 200, eventForInvite(event, q.get('invite') ?? inviteByPath(q.get('path'))));
  });

  route('GET', '/api/event.ics', ({ res, url }) => {
    res.writeHead(200, {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'attachment; filename="kapf-4x30.ics"',
    });
    res.end(toIcs(eventForInvite(event, url.searchParams.get('invite'))));
  });

  route('GET', '/api/riddle', ({ res, url }) => json(res, 200, riddleSet.random(url.searchParams.get('not'))));

  route('POST', '/api/riddle/solve', async ({ req, res }) => {
    const { id, answer } = await body(req);
    if (!riddleSet.check(id, answer)) return json(res, 200, { ok: false });
    return json(res, 200, { ok: true, token: auth.issueRiddleToken(id) });
  });

  route('POST', '/api/registrations', async ({ req, res }) => {
    if (event.registrationDeadline && Date.now() > Date.parse(event.registrationDeadline)) {
      return json(res, 403, { errors: ['Anmeldeschluss ist vorbei. Sorry!'] });
    }
    const input = await body(req);
    if (!auth.verifyRiddleToken(input.riddleToken)) {
      return json(res, 403, { code: 'RIDDLE', errors: ['Zuerst noch kurz das Rätsel lösen, dann klappt’s.'] });
    }
    // Öffentlich: nur die Plan-Punkte und die Gruppengrösse der eigenen Einladung
    const { data, errors } = validateRegistration(input, eventForInvite(event, input.invite), { requireParts: true });
    if (errors.length) return json(res, 400, { errors });
    const created = await store.create({ ...data, note: '' });
    return json(res, 201, { id: created.id, name: created.name, attending: created.attending });
  });

  // Wer kommt? Für die Party-Kachel. Bewusst ohne Namen, nur die Anzahl Begleitung und
  // die Zeitfenster, in der Reihenfolge der Anmeldung (so füllt sich die Party).
  route('GET', '/api/party', async ({ res }) => {
    const guests = (await store.list())
      .filter((r) => r.attending === 'yes')
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .map((r) => ({ plus: r.companions || 0, parts: r.parts ?? [] }));
    return json(res, 200, { hosts: event.hosts, guests });
  });

  // --- Bestenliste der Minigames --------------------------------------------
  if (highscores) {
    route('GET', '/api/highscores', async ({ res }) => json(res, 200, await highscores.list()));

    // Pro Gerät höchstens ein Eintrag alle paar Sekunden, damit niemand die Liste vollspammt.
    const lastPost = new Map();
    route('POST', '/api/highscores', async ({ req, res }) => {
      const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress).split(',')[0].trim();
      const now = Date.now();
      if (now - (lastPost.get(ip) ?? 0) < 3000) return json(res, 429, { error: 'Nid so schnäll!' });
      const { data, error } = validateScore(await body(req));
      if (error) return json(res, 400, { error });
      lastPost.set(ip, now);
      if (lastPost.size > 5000) lastPost.clear();
      const { entry, rank } = await highscores.add(data);
      return json(res, rank ? 201 : 200, { rank, entry, list: (await highscores.list())[data.game] });
    });

    route('DELETE', '/api/admin/highscores/:game/:id', requireAdmin(async ({ res, params }) => {
      if (!(await highscores.remove(params.game, params.id))) return json(res, 404, { error: 'Nicht gefunden' });
      return json(res, 200, { ok: true });
    }));
  }

  // --- Admin ------------------------------------------------------------
  route('POST', '/api/admin/login', async ({ req, res }) => {
    const { password } = await body(req);
    if (!auth.checkPassword(password)) return json(res, 401, { error: 'Falsches Passwort' });
    setCookie(req, res, 'admin', auth.issueAdminToken(), 7 * 24 * 3600);
    return json(res, 200, { ok: true });
  });

  route('POST', '/api/admin/logout', ({ req, res }) => {
    setCookie(req, res, 'admin', '', 0);
    return json(res, 200, { ok: true });
  });

  route('GET', '/api/admin/registrations', requireAdmin(async ({ res }) => {
    const list = await store.list();
    list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return json(res, 200, list);
  }));

  route('GET', '/api/admin/registrations.csv', requireAdmin(async ({ res }) => {
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="anmeldungen.csv"',
    });
    res.end('﻿' + toCsv(await store.list()));
  }));

  route('PATCH', '/api/admin/registrations/:id', requireAdmin(async ({ req, res, params }) => {
    const existing = await store.get(params.id);
    if (!existing) return json(res, 404, { error: 'Nicht gefunden' });
    const input = await body(req);
    // Admin: Gruppengrösse der Einladung, aber alle Plan-Punkte erlaubt (alte Anmeldungen behalten ihre Zeiten)
    const merged = { ...existing, ...input };
    const { data, errors } = validateRegistration(merged, { ...eventForInvite(event, merged.invite), plan: event.plan });
    if (errors.length) return json(res, 400, { errors });
    const note = String(input.note ?? existing.note ?? '').slice(0, 1000);
    return json(res, 200, await store.update(params.id, { ...data, note }));
  }));

  route('DELETE', '/api/admin/registrations/:id', requireAdmin(async ({ res, params }) => {
    if (!(await store.remove(params.id))) return json(res, 404, { error: 'Nicht gefunden' });
    return json(res, 200, { ok: true });
  }));

  // --- Planung (nur Admin) ---------------------------------------------
  if (planning) {
    route('GET', '/api/admin/planning', requireAdmin(async ({ res }) => json(res, 200, await planning.get())));

    route('PUT', '/api/admin/planning', requireAdmin(async ({ req, res }) => {
      const input = await body(req, 500_000);
      const result = await planning.save(input.state, input.version);
      return json(res, result.conflict ? 409 : 200, result.doc);
    }));
  }

  // --- Handler ----------------------------------------------------------
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      for (const r of routes) {
        const m = r.method === req.method && url.pathname.match(r.re);
        if (!m) continue;
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        return await r.handler({ req, res, url, params, cookies: parseCookies(req) });
      }
      if (url.pathname.startsWith('/api/')) return json(res, 404, { error: 'Unbekannt' });
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Nope' });
      // Einladungs-URLs (z. B. /brunch) zeigen dieselbe Seite, das Frontend wählt den Text.
      const pathname = inviteByPath(url.pathname) ? '/' : url.pathname;
      return await serveStatic(pathname, res);
    } catch (err) {
      if (err.status) return json(res, err.status, { error: err.message });
      console.error(err);
      return json(res, 500, { error: 'Da ist etwas explodiert.' });
    }
  });
}

async function serveStatic(pathname, res) {
  let file = join(PUBLIC_DIR, normPath(decodeURIComponent(pathname)));
  if (!file.startsWith(PUBLIC_DIR)) return json(res, 403, { error: 'Nope' });
  try {
    if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
    const content = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
    res.end(content);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 – Hier ist kein Kapf.');
  }
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function body(req, limit = 20_000) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > limit) throw Object.assign(new Error('Zu viel Text'), { status: 413 });
  }
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    throw Object.assign(new Error('Ungültiges JSON'), { status: 400 });
  }
}

function parseCookies(req) {
  return Object.fromEntries(
    (req.headers.cookie ?? '').split(';').filter(Boolean).map((c) => {
      const [k, ...v] = c.trim().split('=');
      return [k, decodeURIComponent(v.join('='))];
    }),
  );
}

function setCookie(req, res, name, value, maxAge) {
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`);
}
