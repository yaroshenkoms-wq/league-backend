const test = require('node:test');
const assert = require('node:assert');
const logic = require('./growthLogic');
const config = require('./growthConfig');

const DAY = 24 * 60 * 60 * 1000;

test('сезон: июль начинает новый, июнь заканчивает прошлый', () => {
  assert.strictEqual(logic.seasonKey(Date.UTC(2026, 7, 22)), 's2026');
  assert.strictEqual(logic.seasonKey(Date.UTC(2027, 4, 9)), 's2026');
  assert.strictEqual(logic.seasonKey(Date.UTC(2027, 6, 1)), 's2027');
  assert.strictEqual(logic.seasonKey(Date.UTC(2026, 5, 30)), 's2025');
  assert.strictEqual(logic.seasonLabel('s2026'), '2026/27');
  assert.strictEqual(logic.seasonLabel('s2099'), '2099/00');
});

test('события: id только из латиницы и цифр, лиги не пустые, id не повторяются', () => {
  const ids = config.EVENTS.map(e => e.id);
  assert.strictEqual(new Set(ids).size, ids.length);
  for (const event of config.EVENTS) {
    assert.match(event.id, /^[a-z0-9]+$/);
    assert.ok(event.league && event.name);
  }
});

test('статус события: скоро, идёт, завершено', () => {
  const event = { from: '2026-09-01', to: '2027-06-15' };
  assert.strictEqual(logic.eventStatus(event, Date.UTC(2026, 7, 1)), 'upcoming');
  assert.strictEqual(logic.eventStatus(event, Date.UTC(2026, 11, 14)), 'active');
  assert.strictEqual(logic.eventStatus(event, Date.UTC(2027, 5, 15, 12)), 'active');
  assert.strictEqual(logic.eventStatus(event, Date.UTC(2027, 5, 17)), 'finished');
});

test('матч входит в событие: лига, пара клубов в любом порядке, туры и даты', () => {
  const clasico = logic.eventById('clasico2627');
  const info = (league, home, away, round = 'Round 10', kickoffMs = Date.UTC(2026, 9, 25)) => ({ leagueName: league, match: { home, away, round }, kickoffMs });
  assert.ok(logic.matchInEvent(clasico, info('La Liga', 'FC Barcelona', 'Real Madrid')));
  assert.ok(logic.matchInEvent(clasico, info('La Liga', 'Real Madrid', 'FC Barcelona')));
  assert.ok(!logic.matchInEvent(clasico, info('La Liga', 'Real Madrid', 'Sevilla')));
  assert.ok(!logic.matchInEvent(clasico, info('Segunda', 'FC Barcelona', 'Real Madrid')));

  const ucl = logic.eventById('ucl2627');
  assert.ok(logic.matchInEvent(ucl, info('Champions League', 'A', 'B')));
  assert.ok(!logic.matchInEvent(ucl, info('Europa League', 'A', 'B')));

  const stage = { league: 'X', fromRound: 3, toRound: 5, from: '2026-10-01' };
  assert.ok(logic.matchInEvent(stage, info('X', 'A', 'B', 'Round 4')));
  assert.ok(!logic.matchInEvent(stage, info('X', 'A', 'B', 'Round 6')));
  assert.ok(!logic.matchInEvent(stage, info('X', 'A', 'B', 'Round 4', Date.UTC(2026, 8, 1))));
});

test('вклад прогноза: очки идут в сезон и в события матча, чужие матчи не считаются', () => {
  const leagues = [{
    name: 'Champions League',
    matches: [{ home: 'Real Madrid', away: 'Inter', date: 'Tue 08 Sep 2026 21:00', round: 'Round 1' }],
  }];
  const index = logic.createMatchIndex(leagues);
  const totals = logic.emptyTotals();
  logic.addContribution(totals, { matchId: 'Real Madrid_Inter_UCL1' }, 3, index);
  logic.addContribution(totals, { matchId: 'Real Madrid_Inter_UCL1' }, 2, index);
  logic.addContribution(totals, { matchId: 'нет такого' }, 9, index);
  assert.deepStrictEqual(totals.bySeason, { s2026: 5 });
  assert.deepStrictEqual(totals.byEvent, { ucl2627: 5 });
  const fields = logic.incrementFields(totals, n => ({ inc: n }));
  assert.deepStrictEqual(fields, { pointsBySeason: { s2026: { inc: 5 } }, pointsByEvent: { ucl2627: { inc: 5 } } });
  assert.deepStrictEqual(logic.incrementFields(logic.emptyTotals(), n => n), {});
});

test('титулы по очкам', () => {
  assert.strictEqual(logic.titleFor(0).id, 'rookie');
  assert.strictEqual(logic.titleFor(19).next.id, 'fan');
  assert.strictEqual(logic.titleFor(60).id, 'analyst');
  assert.strictEqual(logic.titleFor(9999).id, 'oracle');
  assert.strictEqual(logic.titleFor(9999).next, null);
});

const pred = (extra = {}) => ({ processed: true, points: 0, homeScore: 1, awayScore: 0, actualHomeScore: 0, actualAwayScore: 0, joker: false, league: 'L', round: 1, kickoffMs: 0, ...extra });

test('серия: считается по порядку матчей, а не по порядку записи', () => {
  const list = [
    pred({ points: 1, kickoffMs: 3 }), pred({ points: 3, kickoffMs: 1 }), pred({ points: 0, kickoffMs: 4 }),
    pred({ points: 2, kickoffMs: 2 }), pred({ points: 1, kickoffMs: 5 }),
    pred({ processed: false, points: 0, kickoffMs: 6 }),
  ];
  assert.strictEqual(logic.longestStreak(list), 3);
  assert.strictEqual(logic.longestStreak([]), 0);
});

test('значки: считаются по данным, прогресс не выше цели', () => {
  const exact = n => Array.from({ length: n }, (_, i) => pred({ homeScore: 2, awayScore: 1, actualHomeScore: 2, actualAwayScore: 1, points: 3, kickoffMs: i }));
  const badges = logic.computeBadges({ predictions: exact(6), points: 18 });
  const by = Object.fromEntries(badges.map(b => [b.id, b]));
  assert.ok(by.first_prediction.earned && by.first_exact.earned && by.exact_5.earned && by.streak_5.earned);
  assert.ok(!by.exact_25.earned);
  assert.strictEqual(by.exact_25.progress, 6);
  assert.ok(!by.points_100.earned && !by.joker_exact.earned && !by.friends_1.earned && !by.event_joined.earned);
  assert.ok(logic.computeBadges({ predictions: [], invited: 5, events: 1, points: 100 }).filter(b => b.earned).map(b => b.id).sort().join() === 'event_joined,friends_1,friends_5,points_100');
  const joker = logic.computeBadges({ predictions: [pred({ homeScore: 1, awayScore: 1, actualHomeScore: 1, actualAwayScore: 1, joker: true, points: 6 })] });
  assert.ok(joker.find(b => b.id === 'joker_exact').earned);
});

test('весь тур: прогнозы на каждый матч тура; короткие туры не считаются', () => {
  const leagues = [{ name: 'L', matches: Array.from({ length: 5 }, () => ({ round: 'Round 2' })).concat([{ round: 'Round 3' }, { round: 'Round 3' }]) }];
  const sizes = logic.roundSizes(leagues);
  assert.deepStrictEqual(sizes, { 'L|2': 5, 'L|3': 2 });
  const five = Array.from({ length: 5 }, () => pred({ league: 'L', round: 2 }));
  assert.strictEqual(logic.fullRounds(five, sizes), 1);
  assert.strictEqual(logic.fullRounds(five.slice(1), sizes), 0);
  const two = Array.from({ length: 2 }, () => pred({ league: 'L', round: 3 }));
  assert.strictEqual(logic.fullRounds(two, sizes), 0);
});

test('код приглашения: 8 символов без похожих букв, мусор отвергается', () => {
  for (let i = 0; i < 100; i++) {
    const code = logic.makeRefCode();
    assert.strictEqual(code.length, logic.REF_LENGTH);
    assert.ok(!/[01OIL]/.test(code));
    assert.strictEqual(logic.normalizeRef(code.toLowerCase()), code);
  }
  assert.strictEqual(logic.normalizeRef('AB3K9P'), null);
  assert.strictEqual(logic.normalizeRef('AB3K9PQ0'), null);
  assert.strictEqual(logic.normalizeRef(undefined), null);
});

test('принять приглашение: не себе, нужна подтверждённая почта и свежий аккаунт', () => {
  const now = Date.UTC(2026, 11, 14);
  const invitee = { uid: 'b', emailVerified: true, createdMs: now - 2 * DAY };
  assert.strictEqual(logic.referralRefusal({ invitee, inviterId: 'a', nowMs: now }), null);
  assert.strictEqual(logic.referralRefusal({ invitee, inviterId: 'b', nowMs: now }), 'self');
  assert.strictEqual(logic.referralRefusal({ invitee, inviterId: null, nowMs: now }), 'unknown_ref');
  assert.strictEqual(logic.referralRefusal({ invitee: { ...invitee, emailVerified: false }, inviterId: 'a', nowMs: now }), 'email_not_verified');
  assert.strictEqual(logic.referralRefusal({ invitee: { ...invitee, createdMs: now - 30 * DAY }, inviterId: 'a', nowMs: now }), 'account_too_old');
});

test('начислить бонус: нужны почта, прогноз, срок и потолок', () => {
  const now = Date.UTC(2026, 11, 14);
  const referral = { createdMs: now - DAY };
  const ok = { emailVerified: true, hasPrediction: true, inviterBonusFriends: 0 };
  assert.strictEqual(logic.rewardRefusal({ referral, state: ok, nowMs: now }), null);
  assert.strictEqual(logic.rewardRefusal({ referral, state: { ...ok, hasPrediction: false }, nowMs: now }), 'no_prediction');
  assert.strictEqual(logic.rewardRefusal({ referral, state: { ...ok, emailVerified: false }, nowMs: now }), 'email_not_verified');
  assert.strictEqual(logic.rewardRefusal({ referral, state: { ...ok, inviterBonusFriends: config.MAX_BONUS_FRIENDS }, nowMs: now }), 'cap');
  assert.strictEqual(logic.rewardRefusal({ referral: { createdMs: now - 40 * DAY }, state: ok, nowMs: now }), 'expired');
});

test('места: равные очки — одно место; титул сезона по месту', () => {
  const rows = logic.rankRows([{ points: 9 }, { points: 7 }, { points: 7 }, { points: 1 }]);
  assert.deepStrictEqual(rows.map(r => r.rank), [1, 2, 2, 4]);
  assert.deepStrictEqual([1, 2, 10, 11, 100, 101].map(logic.seasonTitleFor), ['leader', 'top10', 'top10', 'top100', 'top100', null]);
});

test('потолок бонуса: 10 друзей по 3 очка = 30', () => {
  assert.strictEqual(config.BONUS_PER_FRIEND * config.MAX_BONUS_FRIENDS, 30);
});
