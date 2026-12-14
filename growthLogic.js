// Чистая логика роста (без базы и сети): сезон, события, значки, титулы, проверка приглашений.
const crypto = require('crypto');
const { makeMatchId, kickoffTime, normalizeTeam } = require('./matchUtils');
const { roundNumber } = require('./scoring');
const config = require('./growthConfig');

const DAY_MS = 24 * 60 * 60 * 1000;

// ============ СЕЗОН ============

// Ключ сезона для поля Firestore: матч июля 2026 — июня 2027 -> "s2026"
function seasonKey(ms) {
  const date = new Date(ms);
  const year = date.getUTCMonth() >= config.SEASON_START_MONTH ? date.getUTCFullYear() : date.getUTCFullYear() - 1;
  return `s${year}`;
}

// "s2026" -> "2026/27"
function seasonLabel(key) {
  const year = Number(String(key).slice(1));
  return `${year}/${String((year + 1) % 100).padStart(2, '0')}`;
}

// ============ СОБЫТИЯ ============

function eventById(id, events = config.EVENTS) {
  return events.find(event => event.id === id) || null;
}

// upcoming — ещё не началось, active — идёт, finished — закончилось
function eventStatus(event, nowMs = Date.now()) {
  if (event.from && nowMs < Date.parse(event.from)) return 'upcoming';
  if (event.to && nowMs > Date.parse(event.to) + DAY_MS) return 'finished';
  return 'active';
}

// Матч входит в событие: лига, при необходимости пара клубов, туры и даты
// info: { leagueName, match, kickoffMs }
function matchInEvent(event, info) {
  if (info.leagueName !== event.league) return false;
  if (event.pairs) {
    const home = normalizeTeam(info.match.home);
    const away = normalizeTeam(info.match.away);
    const same = event.pairs.some(([a, b]) => {
      const x = normalizeTeam(a);
      const y = normalizeTeam(b);
      return (home === x && away === y) || (home === y && away === x);
    });
    if (!same) return false;
  }
  const round = roundNumber(info.match.round);
  if (event.fromRound && (round === null || round < event.fromRound)) return false;
  if (event.toRound && (round === null || round > event.toRound)) return false;
  if (info.kickoffMs !== null && info.kickoffMs !== undefined) {
    if (event.from && info.kickoffMs < Date.parse(event.from)) return false;
    if (event.to && info.kickoffMs > Date.parse(event.to) + DAY_MS) return false;
  }
  return true;
}

// Индекс матчей: matchId -> { leagueName, match, kickoffMs }. Строится один раз за проход, а не на каждый прогноз
function createMatchIndex(leagues) {
  const index = new Map();
  for (const league of leagues) {
    for (const match of league.matches) {
      const kickoff = kickoffTime(match.date, league.name);
      index.set(makeMatchId({ ...match, league: league.name }), {
        leagueName: league.name,
        match,
        kickoffMs: kickoff ? kickoff.getTime() : null,
      });
    }
  }
  return index;
}

function emptyTotals() {
  return { bySeason: {}, byEvent: {} };
}

// Добавляет очки прогноза в сезон и в события, к которым относится его матч. totals — из emptyTotals()
function addContribution(totals, prediction, points, index, events = config.EVENTS) {
  const info = index.get(prediction.matchId);
  if (!info) return;
  const season = seasonKey(info.kickoffMs ?? Date.now());
  totals.bySeason[season] = (totals.bySeason[season] || 0) + points;
  for (const event of events) {
    if (matchInEvent(event, info)) totals.byEvent[event.id] = (totals.byEvent[event.id] || 0) + points;
  }
}

// Поля профиля для set+merge при начислении очков (приращения)
function incrementFields(totals, increment) {
  const fields = {};
  const toIncrements = map => Object.fromEntries(Object.entries(map).map(([key, value]) => [key, increment(value)]));
  if (Object.keys(totals.bySeason).length > 0) fields.pointsBySeason = toIncrements(totals.bySeason);
  if (Object.keys(totals.byEvent).length > 0) fields.pointsByEvent = toIncrements(totals.byEvent);
  return fields;
}

// Поля профиля, которые пересчёт очков записывает (/api/recalculate). Бонус за друзей (inviteBonus, inviteCount),
// код приглашения и список событий сюда не входят: пересчёт их не стирает и не удваивает.
// want: { points, byLeague, growth }, data — текущий профиль
function recalcFields(want, data) {
  return {
    points: want.points,
    pointsByLeague: want.byLeague,
    pointsBySeason: want.growth.bySeason,
    pointsByEvent: { ...Object.fromEntries((data.events || []).map(id => [id, 0])), ...want.growth.byEvent },
  };
}

// ============ ЗНАЧКИ И ТИТУЛЫ ============

function titleFor(points) {
  let current = config.TITLES[0];
  for (const title of config.TITLES) if (points >= title.min) current = title;
  const next = config.TITLES.find(title => title.min > points) || null;
  return { id: current.id, next: next ? { id: next.id, min: next.min } : null };
}

// Самая длинная серия подряд идущих верных прогнозов (очки > 0) в порядке матчей
function longestStreak(predictions) {
  const done = predictions
    .filter(p => p.processed === true)
    .sort((a, b) => (a.kickoffMs || 0) - (b.kickoffMs || 0));
  let best = 0;
  let run = 0;
  for (const p of done) {
    run = p.points > 0 ? run + 1 : 0;
    best = Math.max(best, run);
  }
  return best;
}

const isExact = p => p.processed === true && p.homeScore === p.actualHomeScore && p.awayScore === p.actualAwayScore;

// Сколько матчей в каждом туре каждой лиги: "League|round" -> число
function roundSizes(leagues) {
  const sizes = {};
  for (const league of leagues) {
    for (const match of league.matches) {
      const round = roundNumber(match.round);
      if (round === null) continue;
      const key = `${league.name}|${round}`;
      sizes[key] = (sizes[key] || 0) + 1;
    }
  }
  return sizes;
}

// Тур считается «весь», если в нём хотя бы столько матчей (иначе два матча не тур)
const MIN_ROUND_SIZE = 4;

function fullRounds(predictions, sizes) {
  const counts = {};
  for (const p of predictions) {
    if (p.league && Number.isInteger(p.round)) {
      const key = `${p.league}|${p.round}`;
      counts[key] = (counts[key] || 0) + 1;
    }
  }
  return Object.entries(counts).filter(([key, count]) => (sizes[key] || 0) >= MIN_ROUND_SIZE && count >= sizes[key]).length;
}

// Значки считаются только по данным, которые уже есть. Деньги, ставки и призы с ценностью — нигде.
// input: { predictions: [{ processed, points, homeScore, awayScore, actualHomeScore, actualAwayScore, joker, league, round, kickoffMs }],
//          sizes, points (общие очки за прогнозы), invited (принятые друзья), events (сколько публичных лиг) }
function computeBadges({ predictions, sizes = {}, points = 0, invited = 0, events = 0 }) {
  const exact = predictions.filter(isExact).length;
  const jokerExact = predictions.some(p => isExact(p) && p.joker === true) ? 1 : 0;
  const streak = longestStreak(predictions);
  const rounds = fullRounds(predictions, sizes);
  const defs = [
    ['first_prediction', predictions.length, 1],
    ['predictions_50', predictions.length, 50],
    ['first_exact', exact, 1],
    ['exact_5', exact, 5],
    ['exact_25', exact, 25],
    ['streak_3', streak, 3],
    ['streak_5', streak, 5],
    ['full_round', rounds, 1],
    ['joker_exact', jokerExact, 1],
    ['points_100', points, 100],
    ['friends_1', invited, 1],
    ['friends_5', invited, 5],
    ['event_joined', events, 1],
  ];
  return defs.map(([id, value, target]) => ({ id, earned: value >= target, progress: Math.min(value, target), target }));
}

// ============ ПРИГЛАШЕНИЯ ============

// Без похожих символов, как у кодов лиг
const REF_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const REF_LENGTH = 8;

function makeRefCode(randomInt = crypto.randomInt) {
  let code = '';
  for (let i = 0; i < REF_LENGTH; i++) code += REF_ALPHABET[randomInt(REF_ALPHABET.length)];
  return code;
}

function normalizeRef(raw) {
  const code = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return code.length === REF_LENGTH && [...code].every(ch => REF_ALPHABET.includes(ch)) ? code : null;
}

// Можно ли принять приглашение: возвращает null (можно) или причину отказа.
// invitee: { uid, emailVerified, createdMs }, inviterId, nowMs
function referralRefusal({ invitee, inviterId, nowMs = Date.now() }) {
  if (!inviterId) return 'unknown_ref';
  if (inviterId === invitee.uid) return 'self';
  if (!invitee.emailVerified) return 'email_not_verified';
  if (!invitee.createdMs || nowMs - invitee.createdMs > config.REFERRAL_ACCOUNT_MAX_AGE_DAYS * DAY_MS) return 'account_too_old';
  return null;
}

// Можно ли начислить бонус по принятому приглашению: null (можно) или причина ожидания/отказа
// referral: { createdMs }, state: { emailVerified, hasPrediction, inviterBonusFriends }
function rewardRefusal({ referral, state, nowMs = Date.now() }) {
  if (nowMs - referral.createdMs > config.REFERRAL_REWARD_WINDOW_DAYS * DAY_MS) return 'expired';
  if (!state.emailVerified) return 'email_not_verified';
  if (!state.hasPrediction) return 'no_prediction';
  if (state.inviterBonusFriends >= config.MAX_BONUS_FRIENDS) return 'cap';
  return null;
}

// ============ РЕЙТИНГ ============

// Места по убыванию очков; равные очки — одно место. rows уже отсортированы по очкам
function rankRows(rows) {
  const ranked = rows.map(row => ({ ...row }));
  ranked.forEach((row, i) => {
    row.rank = i > 0 && row.points === ranked[i - 1].points ? ranked[i - 1].rank : i + 1;
  });
  return ranked;
}

// Титул сезона по месту: лидер, десятка, сотня
function seasonTitleFor(rank) {
  if (!rank) return null;
  if (rank === 1) return 'leader';
  if (rank <= 10) return 'top10';
  if (rank <= 100) return 'top100';
  return null;
}

module.exports = {
  seasonKey,
  seasonLabel,
  eventById,
  eventStatus,
  matchInEvent,
  createMatchIndex,
  emptyTotals,
  addContribution,
  incrementFields,
  recalcFields,
  titleFor,
  longestStreak,
  roundSizes,
  fullRounds,
  computeBadges,
  makeRefCode,
  normalizeRef,
  referralRefusal,
  rewardRefusal,
  rankRows,
  seasonTitleFor,
  REF_LENGTH,
};
