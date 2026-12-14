const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { registerGrowthRoutes, deleteGrowthData } = require('./growth');
const logic = require('./growthLogic');
const config = require('./growthConfig');
const { createFakeDb, FieldValue } = require('./fakeDb');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 14, 12);

// Сервер с поддельной базой: вход по заголовку x-uid, подтверждение почты и дата создания аккаунта — из таблицы auth
async function setup() {
  const db = createFakeDb();
  const auth = {};
  const app = express();
  app.use(express.json());
  const requireAuth = (req, res, next) => {
    const uid = req.headers['x-uid'];
    if (!uid || !auth[uid]) return res.status(401).json({ success: false, code: 'unauthorized' });
    req.user = { uid, email_verified: auth[uid].emailVerified };
    next();
  };
  const leagues = [{ name: 'Champions League', matches: [{ home: 'A', away: 'B', date: 'Tue 08 Sep 2026 21:00', round: 'Round 1' }] }];
  registerGrowthRoutes(app, {
    getDb: () => db,
    requireAuth,
    limiter: (req, res, next) => next(),
    verifyToken: async token => {
      if (!auth[token]) throw new Error('bad');
      return { uid: token };
    },
    getAuthUser: async uid => auth[uid],
    getLeagues: () => leagues,
    FieldValue,
    log: () => {},
    now: () => NOW,
  });
  const server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/growth`;
  const call = async (method, path, uid, body) => {
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(uid ? { 'x-uid': uid, authorization: `Bearer ${uid}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  };
  const addUser = (uid, { verified = true, ageDays = 1, points = 0, extra = {} } = {}) => {
    auth[uid] = { emailVerified: verified, createdMs: NOW - ageDays * DAY };
    db.store.set(`users/${uid}`, { username: `name-${uid}`, points, ...extra });
  };
  const addPrediction = uid => db.store.set(`predictions/${uid}_1`, { userId: uid, matchId: 'A_B_UCL1', processed: false, points: 0 });
  return { db, auth, call, addUser, addPrediction, close: () => server.close() };
}

test('приглашение: бонус один раз и только после подтверждённой почты и прогноза друга', async t => {
  const s = await setup();
  t.after(s.close);
  s.addUser('inviter', { points: 10 });
  s.addUser('friend');

  const me = await s.call('GET', '/me', 'inviter');
  assert.strictEqual(me.body.inviteCode.length, logic.REF_LENGTH);
  assert.strictEqual(me.body.bonus, 0);
  // Тот же код при повторном запросе
  assert.strictEqual((await s.call('GET', '/me', 'inviter')).body.inviteCode, me.body.inviteCode);

  // Друг принял, но ещё не прогнозировал: ждём
  const claim = await s.call('POST', '/referral', 'friend', { ref: me.body.inviteCode });
  assert.strictEqual(claim.body.status, 'pending');
  assert.strictEqual(s.db.store.get('users/inviter').inviteBonus, undefined);

  // После прогноза: бонус, и повторные запросы его не удваивают
  s.addPrediction('friend');
  assert.strictEqual((await s.call('POST', '/referral/check', 'friend')).body.status, 'rewarded');
  assert.strictEqual((await s.call('POST', '/referral/check', 'friend')).body.status, 'rewarded');
  assert.strictEqual((await s.call('POST', '/referral', 'friend', { ref: me.body.inviteCode })).body.status, 'rewarded');
  assert.strictEqual(s.db.store.get('users/inviter').inviteBonus, config.BONUS_PER_FRIEND);
  assert.strictEqual(s.db.store.get('users/inviter').inviteCount, 1);

  // Пригласивший видит бонус и значок «первый друг»; очки за прогнозы не менялись
  const after = await s.call('GET', '/me', 'inviter');
  assert.strictEqual(after.body.bonus, config.BONUS_PER_FRIEND);
  assert.strictEqual(after.body.invited, 1);
  assert.strictEqual(after.body.points, 10);
  assert.ok(after.body.badges.find(b => b.id === 'friends_1').earned);
});

test('приглашение: бонус начисляется при открытии экрана пригласившего, если друг уже сыграл', async t => {
  const s = await setup();
  t.after(s.close);
  s.addUser('inviter');
  s.addUser('friend');
  const { inviteCode } = (await s.call('GET', '/me', 'inviter')).body;
  await s.call('POST', '/referral', 'friend', { ref: inviteCode });
  s.addPrediction('friend');
  const me = await s.call('GET', '/me', 'inviter');
  assert.strictEqual(me.body.bonus, config.BONUS_PER_FRIEND);
});

test('приглашение: накрутка не проходит (себе, старый аккаунт, без почты, чужой код)', async t => {
  const s = await setup();
  t.after(s.close);
  s.addUser('inviter');
  const { inviteCode } = (await s.call('GET', '/me', 'inviter')).body;
  s.addUser('old', { ageDays: 40 });
  s.addUser('noMail', { verified: false });
  s.addUser('friend');
  for (const uid of ['inviter', 'old', 'noMail']) {
    s.addPrediction(uid);
    const r = await s.call('POST', '/referral', uid, { ref: inviteCode });
    assert.strictEqual(r.body.status, 'ignored', uid);
  }
  assert.strictEqual((await s.call('POST', '/referral', 'friend', { ref: 'ZZZZZZZZ' })).body.status, 'ignored');
  assert.strictEqual((await s.call('POST', '/referral', 'friend', { ref: 'мусор' })).body.status, 'ignored');
  assert.ok(![...s.db.store.keys()].some(k => k.startsWith('referrals/')));
  assert.strictEqual((await s.call('POST', '/referral', null, { ref: inviteCode })).status, 401);
});

test('приглашение: второй пригласивший друга не получает бонус (один друг — один бонус)', async t => {
  const s = await setup();
  t.after(s.close);
  s.addUser('a');
  s.addUser('b');
  s.addUser('friend');
  const codeA = (await s.call('GET', '/me', 'a')).body.inviteCode;
  const codeB = (await s.call('GET', '/me', 'b')).body.inviteCode;
  s.addPrediction('friend');
  await s.call('POST', '/referral', 'friend', { ref: codeA });
  await s.call('POST', '/referral', 'friend', { ref: codeB });
  assert.strictEqual(s.db.store.get('users/a').inviteBonus, config.BONUS_PER_FRIEND);
  assert.strictEqual(s.db.store.get('users/b').inviteBonus, undefined);
});

test('приглашение: потолок бонуса', async t => {
  const s = await setup();
  t.after(s.close);
  s.addUser('inviter');
  const { inviteCode } = (await s.call('GET', '/me', 'inviter')).body;
  for (let i = 0; i < config.MAX_BONUS_FRIENDS + 3; i++) {
    s.addUser(`f${i}`);
    s.addPrediction(`f${i}`);
    await s.call('POST', '/referral', `f${i}`, { ref: inviteCode });
  }
  const inviter = s.db.store.get('users/inviter');
  assert.strictEqual(inviter.inviteCount, config.MAX_BONUS_FRIENDS);
  assert.strictEqual(inviter.inviteBonus, config.MAX_BONUS_FRIENDS * config.BONUS_PER_FRIEND);
});

test('пересчёт очков не трогает бонус и список событий', () => {
  const data = { points: 5, inviteBonus: 9, inviteCount: 3, inviteCode: 'X', events: ['ucl2627'] };
  const fields = logic.recalcFields({ points: 5, byLeague: {}, growth: { bySeason: { s2026: 5 }, byEvent: {} } }, data);
  assert.deepStrictEqual(Object.keys(fields).sort(), ['points', 'pointsByEvent', 'pointsByLeague', 'pointsBySeason']);
  assert.deepStrictEqual(fields.pointsByEvent, { ucl2627: 0 });
});

test('публичные лиги: вход без кода, рейтинг по очкам события, выход, место вне верхних строк', async t => {
  const s = await setup();
  t.after(s.close);
  s.db.store.set('meta/leaderboard', { version: 1, growthVersion: 1 });
  s.addUser('a', { extra: { pointsByEvent: { ucl2627: 7 } } });
  s.addUser('b', { extra: { pointsByEvent: { ucl2627: 4 } } });
  s.addUser('c', { extra: { pointsByEvent: { ucl2627: 4 } } });
  s.addUser('outsider', { extra: { pointsByEvent: { ucl2627: 99 } } }); // не вступал

  for (const uid of ['a', 'b', 'c']) assert.strictEqual((await s.call('POST', '/events/ucl2627/join', uid)).body.event.joined, true);
  assert.strictEqual((await s.call('POST', '/events/ucl2627/join', 'a')).body.success, true); // повторно — не ошибка
  assert.strictEqual(s.db.store.get('users/a').events.length, 1);

  const board = await s.call('GET', '/events/ucl2627/leaderboard', 'b');
  assert.deepStrictEqual(board.body.leaderboard.map(r => [r.userId, r.points, r.rank]), [['a', 7, 1], ['b', 4, 2], ['c', 4, 2]]);
  assert.deepStrictEqual(board.body.me, { rank: 2, points: 4 });
  assert.strictEqual(board.body.event.members, 3);
  // В ответе только имя, очки и место
  assert.deepStrictEqual(Object.keys(board.body.leaderboard[0]).sort(), ['points', 'rank', 'userId', 'username']);

  // Гость видит рейтинг без «моего места»
  const guest = await s.call('GET', '/events/ucl2627/leaderboard');
  assert.strictEqual(guest.body.me, null);
  assert.strictEqual(guest.body.leaderboard.length, 3);

  assert.strictEqual((await s.call('POST', '/events/ucl2627/leave', 'a')).body.success, true);
  assert.deepStrictEqual(s.db.store.get('users/a').events, []);
  assert.strictEqual((await s.call('POST', '/events/nope/join', 'a')).status, 404);
});

test('публичные лиги: без подтверждённой почты и в завершённое событие вступить нельзя; лимит событий', async t => {
  const s = await setup();
  t.after(s.close);
  s.addUser('nomail', { verified: false });
  assert.strictEqual((await s.call('POST', '/events/ucl2627/join', 'nomail')).status, 403);
  s.addUser('u');
  const finished = config.EVENTS.find(e => e.id === 'ucl2627');
  const saved = finished.to;
  finished.to = '2026-10-01';
  assert.strictEqual((await s.call('POST', '/events/ucl2627/join', 'u')).body.code, 'event_finished');
  finished.to = saved;
  s.db.store.get('users/u').events = Array.from({ length: config.MAX_EVENTS_PER_USER }, (_, i) => `x${i}`);
  assert.strictEqual((await s.call('POST', '/events/ucl2627/join', 'u')).body.code, 'too_many_events');
});

test('публичные лиги: пока очки не пересчитаны, рейтинг помечен как не готовый', async t => {
  const s = await setup();
  t.after(s.close);
  const board = await s.call('GET', '/events/ucl2627/leaderboard');
  assert.strictEqual(board.body.ready, false);
  assert.strictEqual((await s.call('GET', '/season')).body.ready, false);
});

test('список событий: участников по числу вступивших, «вы вступили» только у вошедшего', async t => {
  const s = await setup();
  t.after(s.close);
  s.addUser('a', { extra: { events: ['ucl2627'] } });
  s.addUser('b');
  const asA = (await s.call('GET', '/events', 'a')).body.events;
  assert.strictEqual(asA.find(e => e.id === 'ucl2627').joined, true);
  assert.strictEqual(asA.find(e => e.id === 'ucl2627').members, 1);
  assert.strictEqual(asA.find(e => e.id === 'uel2627').joined, false);
  const guest = (await s.call('GET', '/events')).body.events;
  assert.ok(guest.every(e => e.joined === false));
  assert.ok(guest.every(e => ['upcoming', 'active', 'finished'].includes(e.status)));
});

test('сезонный рейтинг: верхние строки, моё место, титул', async t => {
  const s = await setup();
  t.after(s.close);
  s.db.store.set('meta/leaderboard', { version: 1, growthVersion: 1 });
  s.addUser('a', { extra: { pointsBySeason: { s2026: 30 } } });
  s.addUser('b', { extra: { pointsBySeason: { s2026: 20 } } });
  s.addUser('c', { extra: { pointsBySeason: { s2025: 99 } } }); // прошлый сезон не считается
  const board = await s.call('GET', '/season', 'b');
  assert.deepStrictEqual(board.body.leaderboard.map(r => [r.userId, r.points, r.rank]), [['a', 30, 1], ['b', 20, 2]]);
  assert.deepStrictEqual(board.body.me, { rank: 2, points: 20, title: 'top10' });
  assert.strictEqual(board.body.season.label, '2026/27');
});

test('удаление аккаунта убирает код приглашения и принятые приглашения', async t => {
  const s = await setup();
  t.after(s.close);
  s.addUser('inviter');
  s.addUser('friend');
  const { inviteCode } = (await s.call('GET', '/me', 'inviter')).body;
  await s.call('POST', '/referral', 'friend', { ref: inviteCode });
  assert.ok(s.db.store.has(`invites/${inviteCode}`));
  assert.ok(s.db.store.has('referrals/friend'));

  await deleteGrowthData(s.db, 'inviter');
  assert.ok(!s.db.store.has(`invites/${inviteCode}`));
  assert.ok(!s.db.store.has('referrals/friend'));

  // Друг удаляет аккаунт: его запись о приглашении тоже уходит
  s.addUser('inviter2');
  s.addUser('friend2');
  const code2 = (await s.call('GET', '/me', 'inviter2')).body.inviteCode;
  await s.call('POST', '/referral', 'friend2', { ref: code2 });
  await deleteGrowthData(s.db, 'friend2');
  assert.ok(!s.db.store.has('referrals/friend2'));
});

test('чата в публичных лигах нет: адреса сообщений лиги для события отвечают «не найдено»', async t => {
  const s = await setup();
  t.after(s.close);
  s.addUser('a', { extra: { events: ['ucl2627'] } });
  const { registerGroupRoutes } = require('./groups');
  const app = express();
  app.use(express.json());
  const pass = (req, res, next) => { req.user = { uid: 'a', email_verified: true }; next(); };
  registerGroupRoutes(app, {
    getDb: () => s.db, requireAuth: pass, limiter: pass, chatLimiter: pass,
    getOverallLeaderboard: async () => [], findMatch: () => null, hasStarted: () => false, log: () => {},
  });
  const server = await new Promise(resolve => { const x = app.listen(0, () => resolve(x)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/groups/ucl2627`;
  assert.strictEqual((await fetch(`${base}/messages`)).status, 404);
  const post = await fetch(`${base}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'hi' }) });
  assert.strictEqual(post.status, 404);
});
