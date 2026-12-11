import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createApp } from '../src/app.js';
import { createJsonStore } from '../src/store.js';
import { createPlanningStore } from '../src/planning.js';
import { createHighscoreStore } from '../src/highscores.js';
import { event, riddles } from '../config/event.js';

let server, base, dir;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kapf-'));
  server = createApp({ event, riddles, store: createJsonStore(join(dir, 'r.json')), planning: createPlanningStore(join(dir, 'p.json')), highscores: createHighscoreStore(join(dir, 'h.json')), adminPassword: 'geheim' });
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}`;
});
after(async () => {
  server.close();
  await rm(dir, { recursive: true, force: true });
});

const call = async (path, { method = 'GET', body, cookie, ip } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(ip ? { 'X-Forwarded-For': ip } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null), res };
};

test('Rätsel verrät die Antwort nicht', async () => {
  const { data } = await call('/api/riddle');
  assert.ok(data.id && data.question);
  assert.equal(data.answers, undefined);
});

test('Anmeldung ohne Rätsel wird abgelehnt', async () => {
  const { status, data } = await call('/api/registrations', { method: 'POST', body: { name: 'X', attending: 'yes' } });
  assert.equal(status, 403);
  assert.equal(data.code, 'RIDDLE');
});

test('Falsche Antwort gibt kein Token', async () => {
  const { data } = await call('/api/riddle/solve', { method: 'POST', body: { id: 'alter', answer: '119' } });
  assert.equal(data.ok, false);
  assert.equal(data.token, undefined);
});

test('Ganzer Ablauf: Rätsel → Anmeldung → Admin', async () => {
  const solved = await call('/api/riddle/solve', { method: 'POST', body: { id: 'handtuch', answer: '  HandTuch ' } });
  assert.equal(solved.data.ok, true);

  const bad = await call('/api/registrations', { method: 'POST', body: { riddleToken: solved.data.token, attending: 'yes' } });
  assert.equal(bad.status, 400);

  const noParts = await call('/api/registrations', {
    method: 'POST',
    body: { riddleToken: solved.data.token, name: 'Heidi', attending: 'yes', companions: '2', diet: 'vegi', sleepover: 'on' },
  });
  assert.equal(noParts.status, 400, 'ohne Zeitfenster geht es nicht');

  const reg = await call('/api/registrations', {
    method: 'POST',
    body: { riddleToken: solved.data.token, name: 'Heidi Muster', attending: 'yes', companions: '5', diet: 'vegi', sleepover: 'on', car: 'on', parts: ['nacht', 'abend', 'nachmittag', 'quatsch'] },
  });
  assert.equal(reg.status, 201);

  const party = await call('/api/party');
  assert.deepEqual(party.data.guests, [{ plus: 5, parts: ['abend', 'nacht'] }], 'keine Namen, nur Begleitung und Zeiten');

  assert.equal((await call('/api/admin/registrations')).status, 401);
  assert.equal((await call('/api/admin/login', { method: 'POST', body: { password: 'falsch' } })).status, 401);

  const login = await call('/api/admin/login', { method: 'POST', body: { password: 'geheim' } });
  const cookie = login.res.headers.get('set-cookie').split(';')[0];

  const list = await call('/api/admin/registrations', { cookie });
  assert.equal(list.data.length, 1);
  assert.equal(list.data[0].companions, 5);
  assert.deepEqual(list.data[0].parts, ['abend', 'nacht'], 'Nachmittag braucht keine Anmeldung');
  assert.equal(list.data[0].car, 'yes');
  assert.equal(list.data[0].sleepover, 'yes');

  const patched = await call(`/api/admin/registrations/${reg.data.id}`, { method: 'PATCH', cookie, body: { attending: 'no', note: 'abgesagt per SMS' } });
  assert.equal(patched.data.attending, 'no');
  assert.equal(patched.data.companions, 0);
  assert.equal(patched.data.sleepover, 'no');
  assert.equal(patched.data.car, 'no');
  assert.equal(patched.data.note, 'abgesagt per SMS');
  assert.equal((await call('/api/party')).data.guests.length, 0);

  const csv = await fetch(`${base}/api/admin/registrations.csv`, { headers: { Cookie: cookie } });
  const csvText = await csv.text();
  assert.match(csvText, /Heidi/);
  assert.match(csvText, /sleepover/);
  assert.match(csvText, /;car;/);

  assert.equal((await call(`/api/admin/registrations/${reg.data.id}`, { method: 'DELETE', cookie })).status, 200);
  assert.equal((await call('/api/admin/registrations', { cookie })).data.length, 0);
});

test('Event liefert Anfahrt (Koordinaten, Haltestelle, Startpunkte)', async () => {
  const { data } = await call('/api/event');
  assert.equal(data.stop.id, '8576713');
  assert.ok(data.coords.lat > 46.86 && data.coords.lon > 7.76);
  assert.deepEqual(data.origins.map((o) => o.label), ['Bärn', 'Oberdiessbach', 'Herblige', 'Schüpbach']);
});

test('Kalenderdatei', async () => {
  const res = await fetch(`${base}/api/event.ics`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/calendar/);
  const ics = await res.text();
  assert.match(ics, /^BEGIN:VCALENDAR\r\n/);
  assert.match(ics, /DTSTART;TZID=Europe\/Zurich:20270522T160000\r\n/);
  assert.match(ics, /GEO:46\.86482;7\.767364/);
  for (const line of ics.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, line);
});

test('Statische Dateien & kein Path-Traversal', async () => {
  const res = await fetch(`${base}/`);
  assert.match(await res.text(), /Kapf/);
  const trav = await fetch(`${base}/..%2f..%2fpackage.json`);
  assert.notEqual(trav.status, 200);
});

test('Planung: nur Admin, Startstand, Speichern mit Versionsprüfung', async () => {
  assert.equal((await call('/api/admin/planning')).status, 401);
  assert.equal((await call('/api/admin/planning', { method: 'PUT', body: {} })).status, 401);

  const login = await call('/api/admin/login', { method: 'POST', body: { password: 'geheim' } });
  const cookie = login.res.headers.get('set-cookie').split(';')[0];

  const start = await call('/api/admin/planning', { cookie });
  assert.equal(start.status, 200);
  assert.equal(start.data.version, 0);
  assert.equal(start.data.state.budget, 4000);
  assert.ok(start.data.state.tasks.length > 0);

  const state = { ...start.data.state, budget: 4500 };
  state.tasks[0].done = true;
  state.tasks.push({ id: 'x1', owner: 'nobody', text: 'wird verworfen' });
  const saved = await call('/api/admin/planning', { method: 'PUT', cookie, body: { version: 0, state } });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.version, 1);
  assert.equal(saved.data.state.budget, 4500);
  assert.equal(saved.data.state.tasks[0].done, true);
  assert.ok(!saved.data.state.tasks.some((t) => t.id === 'x1'));

  const stale = await call('/api/admin/planning', { method: 'PUT', cookie, body: { version: 0, state } });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.version, 1);

  const bad = await call('/api/admin/planning', { method: 'PUT', cookie, body: { version: 1, state: { tasks: 'x' } } });
  assert.equal(bad.status, 400);
});

test('Spontan schliesst die anderen Zeitfenster aus, mehr als 5 Begleitpersonen nicht', async () => {
  const { data: { token } } = await call('/api/riddle/solve', { method: 'POST', body: { id: 'alter', answer: '120' } });
  const many = await call('/api/registrations', { method: 'POST', body: { riddleToken: token, name: 'Ueli', attending: 'yes', companions: 6, parts: ['spontan'] } });
  assert.equal(many.status, 400);
  const ok = await call('/api/registrations', { method: 'POST', body: { riddleToken: token, name: 'Ueli', attending: 'yes', parts: ['vormittag', 'spontan'] } });
  assert.equal(ok.status, 201);
  const no = await call('/api/registrations', { method: 'POST', body: { riddleToken: token, name: 'Vreni', attending: 'no' } });
  assert.equal(no.status, 201, 'Absage braucht kein Zeitfenster');
});

test('Zwei Einladungen: /brunch für Familien, / für das Fest', async () => {
  const page = await fetch(`${base}/brunch`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Kapf/);

  const { data: brunch } = await call('/api/event?path=/brunch');
  assert.equal(brunch.invite, 'brunch');
  assert.deepEqual(brunch.plan.map((p) => p.id), ['vormittag', 'nachmittag', 'abend', 'nacht']);
  assert.deepEqual(brunch.plan.filter((p) => p.extra).map((p) => p.id), ['abend', 'nacht'], 'Abend und Nacht: wer mag');
  const { data: fest } = await call('/api/event?path=/');
  assert.equal(fest.invite, 'fest');
  assert.deepEqual(fest.plan.map((p) => p.id), ['nachmittag', 'abend', 'nacht']);
  assert.equal((await call('/api/event')).data.plan.length, 4, 'ohne Einladung: ganzer Plan');

  const ics = await (await fetch(`${base}/api/event.ics?invite=brunch`)).text();
  assert.match(ics, /DTSTART;TZID=Europe\/Zurich:20270522T103000/);

  const { data: { token } } = await call('/api/riddle/solve', { method: 'POST', body: { id: 'alter', answer: '120' } });
  // Über den Brunch-Link: grössere Familien, Brunch und wer mag auch Abend/Nacht
  const grosi = await call('/api/registrations', {
    method: 'POST',
    body: { riddleToken: token, invite: 'brunch', name: 'Grosi', attending: 'yes', companions: 7, parts: ['vormittag', 'quatsch'] },
  });
  assert.equal(grosi.status, 201);
  const onkel = await call('/api/registrations', {
    method: 'POST',
    body: { riddleToken: token, invite: 'brunch', name: 'Onkel', attending: 'yes', parts: ['vormittag', 'abend', 'nacht'] },
  });
  assert.equal(onkel.status, 201);
  // Über den Fest-Link: kein Brunch
  const kollege = await call('/api/registrations', {
    method: 'POST',
    body: { riddleToken: token, invite: 'quatsch', name: 'Kollege', attending: 'yes', parts: ['vormittag', 'abend'] },
  });
  assert.equal(kollege.status, 201);

  const login = await call('/api/admin/login', { method: 'POST', body: { password: 'geheim' } });
  const cookie = login.res.headers.get('set-cookie').split(';')[0];
  const list = (await call('/api/admin/registrations', { cookie })).data;
  const g = list.find((r) => r.name === 'Grosi');
  const k = list.find((r) => r.name === 'Kollege');
  assert.equal(g.invite, 'brunch');
  assert.deepEqual(g.parts, ['vormittag']);
  assert.deepEqual(list.find((r) => r.name === 'Onkel').parts, ['vormittag', 'abend', 'nacht']);
  assert.equal(k.invite, 'fest');
  assert.deepEqual(k.parts, ['abend']);

  // Admin darf die Familie mit 7 Begleitpersonen bearbeiten, ohne dass die Grösse scheitert
  const edited = await call(`/api/admin/registrations/${g.id}`, { method: 'PATCH', cookie, body: { note: 'bringt Zopf' } });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.companions, 7);
});

test('Bestenliste: Name freiwillig, Top 10, plausibel, Admin kann löschen', async () => {
  const empty = await call('/api/highscores');
  assert.deepEqual(empty.data, { downhill: [], tent: [], pong: [] });

  let n = 0;
  const post = (body) => call('/api/highscores', { method: 'POST', body, ip: `10.0.0.${++n}` });

  assert.equal((await post({ game: 'tetris', score: 5 })).status, 400);
  assert.equal((await post({ game: 'pong', score: 6 })).status, 400, 'mehr als 5:0 geht nicht');
  assert.equal((await post({ game: 'downhill', score: 1.5 })).status, 400);
  assert.equal((await post({ game: 'downhill', score: -3 })).status, 400);

  const anon = await post({ game: 'downhill', score: 120 });
  assert.equal(anon.status, 201);
  assert.equal(anon.data.rank, 1);
  assert.equal(anon.data.entry.name, '', 'ohne Name = anonym');

  const named = await post({ game: 'downhill', score: 300, name: '  Röbu\n der   Schnelle mit sehr langem Namen ' });
  assert.equal(named.data.rank, 1);
  assert.equal(named.data.entry.name, 'Röbu der Schnelle mi');
  assert.deepEqual(named.data.list.map((e) => e.score), [300, 120]);

  for (let i = 0; i < 9; i++) await post({ game: 'downhill', score: 200 + i });
  const list = (await call('/api/highscores')).data.downhill;
  assert.equal(list.length, 10);
  assert.ok(!list.some((e) => e.score === 120), 'der Letzte fliegt raus');

  const tooLow = await post({ game: 'downhill', score: 50, name: 'Pech' });
  assert.equal(tooLow.status, 200);
  assert.equal(tooLow.data.rank, null);

  // Gleichstand: wer zuerst da war, bleibt vorne
  await post({ game: 'pong', score: 3, name: 'Erst' });
  const tie = await post({ game: 'pong', score: 3, name: 'Zweit' });
  assert.equal(tie.data.rank, 2);

  // Spam-Schutz pro Gerät
  assert.equal((await call('/api/highscores', { method: 'POST', body: { game: 'tent', score: 10 }, ip: '10.9.9.9' })).status, 201);
  assert.equal((await call('/api/highscores', { method: 'POST', body: { game: 'tent', score: 20 }, ip: '10.9.9.9' })).status, 429);

  const id = named.data.entry.id;
  assert.equal((await call(`/api/admin/highscores/downhill/${id}`, { method: 'DELETE' })).status, 401);
  const login = await call('/api/admin/login', { method: 'POST', body: { password: 'geheim' } });
  const cookie = login.res.headers.get('set-cookie').split(';')[0];
  assert.equal((await call(`/api/admin/highscores/downhill/${id}`, { method: 'DELETE', cookie })).status, 200);
  assert.ok(!(await call('/api/highscores')).data.downhill.some((e) => e.id === id));
});
