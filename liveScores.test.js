const test = require('node:test');
const assert = require('node:assert');
const { leaguesToPoll, roundsToPoll, parseMatches, mapEvents, createLiveScores } = require('./liveScores');

const HOUR = 3600 * 1000;
const NOW = Date.parse('2026-11-28T15:00:00Z');

// goals: [[1, 0], [1, 1]] — счёт после каждого гола; final: [h, a] — матч закончен
const event = (home, away, goals, { final = null, date = '2026-11-28T14:00:00Z' } = {}) => ({
  matchDateTimeUTC: date,
  team1: { teamName: home, shortName: home },
  team2: { teamName: away, shortName: away },
  matchIsFinished: final !== null,
  goals: goals.map(([h, a]) => ({ scoreTeam1: h, scoreTeam2: a })),
  matchResults: final ? [{ resultTypeID: 2, pointsTeam1: final[0], pointsTeam2: final[1] }] : [],
});

test('опрашиваются только лиги с матчем в окне [-3 ч, +5 мин]', () => {
  const leagues = [
    { name: 'Bundesliga', matches: [{ kickoffMs: NOW - 2 * HOUR }] },
    { name: 'Europa League', matches: [{ kickoffMs: NOW - 4 * HOUR }, { kickoffMs: NOW + 10 * 60000 }] },
    { name: 'Conference League', matches: [{ kickoffMs: NOW + 4 * 60000 }] },
    { name: 'Champions League', matches: [{ kickoffMs: null }] },
    { name: 'Unknown', matches: [{ kickoffMs: NOW }] },
  ];
  assert.deepStrictEqual(leaguesToPoll(leagues, NOW).map(l => l.name), ['Bundesliga', 'Conference League']);
  const league = { matches: [{ kickoffMs: NOW, round: 14 }, { kickoffMs: NOW, round: 14 }, { kickoffMs: NOW + 48 * HOUR, round: 15 }] };
  assert.deepStrictEqual(roundsToPoll(league, NOW), [14]);
});

test('разбор матчей: идёт, закончен; без счёта и ещё не начатые пропускаются', () => {
  const parsed = parseMatches([
    event('Arsenal', 'Chelsea', [[1, 0], [2, 1], [1, 1]]),
    event('Leeds', 'Fulham', [[1, 0], [2, 0]], { final: [1, 0] }), // второй гол отменили
    event('Spurs', 'Everton', []),
    event('Villa', 'Wolves', [[1, 0]], { date: '2026-11-28T16:00:00Z' }),
    { broken: true },
  ], NOW);
  assert.deepStrictEqual(parsed.map(e => [e.homeScore, e.awayScore, e.minute, e.status]), [
    [2, 1, '', 'in'], [1, 0, 'FT', 'ft'],
  ]);
  assert.deepStrictEqual(parseMatches(null, NOW), []);
});

test('сопоставление команд источника с нашими: обе команды, ближайший по времени матч', () => {
  const matches = [
    { matchId: 'Manchester United_Nottingham Forest', home: 'Manchester United', away: 'Nottingham Forest', kickoffMs: NOW - HOUR },
    { matchId: 'Celtic_Rangers_SPFL5', home: 'Celtic', away: 'Rangers', kickoffMs: NOW - 30 * 24 * HOUR },
    { matchId: 'Celtic_Rangers_SPFL20', home: 'Celtic', away: 'Rangers', kickoffMs: NOW - HOUR },
  ];
  const events = parseMatches([
    event('Manchester United', 'Nottingham Forest', [[1, 0]], { date: new Date(NOW - HOUR).toISOString() }),
    event('Celtic', 'Rangers', [[0, 1], [0, 2]], { date: new Date(NOW - HOUR).toISOString() }),
    event('Celtic', 'Hearts', [[0, 1], [0, 2]], { date: new Date(NOW - HOUR).toISOString() }),
  ], NOW);
  const mapped = mapEvents(events, matches);
  assert.strictEqual(mapped.size, 2);
  assert.deepStrictEqual(mapped.get('Manchester United_Nottingham Forest').home, 1);
  assert.strictEqual(mapped.get('Celtic_Rangers_SPFL20').away, 2);
  assert.ok(!mapped.has('Celtic_Rangers_SPFL5'));
});

test('опрос: записи по матчам, истечение через 6 часов, ошибки не ломают и предупреждают раз в час', async () => {
  let now = NOW;
  let fail = false;
  let calls = 0;
  const logs = [];
  const live = createLiveScores({
    getLeagues: () => [{ name: 'Bundesliga', matches: [{ matchId: 'A_B', home: 'A', away: 'B', round: 12, kickoffMs: NOW - HOUR }] }],
    fetchJson: async () => {
      calls++;
      if (fail) throw new Error('HTTP 500');
      return [event('A', 'B', [[1, 0], [1, 1]], { date: new Date(NOW - HOUR).toISOString() })];
    },
    now: () => now,
    log: (level, message) => logs.push([level, message]),
  });

  assert.deepStrictEqual(await live.pollOnce(), ['Bundesliga']);
  assert.deepStrictEqual(live.get('A_B'), { home: 1, away: 1, minute: '', status: 'in' });
  assert.strictEqual(live.get('nothing'), null);

  fail = true;
  now += 2 * 60000;
  await live.pollOnce();
  now += 2 * 60000;
  await live.pollOnce();
  assert.strictEqual(calls, 2, 'после ошибки пауза 4 минуты');
  now += 2 * 60000;
  await live.pollOnce();
  assert.strictEqual(calls, 3);
  assert.strictEqual(logs.length, 1, 'одно предупреждение в час');
  assert.strictEqual(logs[0][0], 'WARN');
  assert.ok(live.get('A_B'), 'старые данные остаются при ошибке');

  now = NOW - HOUR + 6 * HOUR + 1;
  assert.strictEqual(live.get('A_B'), null);
  await live.pollOnce(); // вне окна 3 ч — не опрашивается, запись удалена
  assert.strictEqual(live._live.size, 0);
});
