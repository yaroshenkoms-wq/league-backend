// Живой счёт матчей для показа в приложении. На очки не влияет.
//
// Источник — OpenLigaDB (api.openligadb.de): бесплатно, без ключа, лицензия ODbL 1.0 (нужно указать источник).
// ESPN с нашего сервера не отвечает (HTTP 403), поэтому больше не используется.
// Счета в OpenLigaDB вносят люди: бывают задержки. Остальные лиги там не ведутся или ведутся с большим опозданием.

const { makeTeamResolver } = require('./matchUtils');

const OPENLIGADB_BASE = 'https://api.openligadb.de/getmatchdata';
const SEASON = 2026;

// Наша лига -> код лиги в OpenLigaDB
const LIVE_CODES = {
  Bundesliga: 'bl1',
  'Champions League': 'ucl',
  'Europa League': 'uel2026',
  'Conference League': 'uecl2026',
};

// Немецкие названия клубов -> наши. Отдельно от TEAM_ALIASES: те участвуют в ID матчей, здесь только показ счёта
const LIVE_TEAM_NAMES = {
  'AS Rom': 'AS Roma',
  'AEK Athen': 'AEK Athens',
  'Slavia Prag': 'Slavia Praha',
  'AC Mailand': 'AC Milan',
  'Hapoel Beer Scheva': 'H. Beer-Sheva',
  'Dinamo Zagreb': 'GNK Dinamo',
  'Olympiakos Piräus': 'Olympiacos',
  'OFI Kreta': 'OFI Crete',
  'Viktoria Pilsen': 'Viktoria Plzen',
  'Union Saint-Gilloise': 'Union SG',
  'NEC Nijmegen': 'N.E.C.',
  'Roter Stern Belgrad': 'Crvena Zvezda',
  'ZSKA Sofia': 'CSKA Sofia',
  'FK Kairat': 'Kairat Almaty',
  'Paphos FC': 'Pafos',
  'FC Kopenhagen': 'Copenhagen',
  'VV Sint-Truiden': 'Sint-Truidense',
  'Lincoln Red Imps': 'L. Red Imps',
};

const POLL_INTERVAL_MS = 2 * 60 * 1000;
// Опрашиваем лигу, если в ней есть матч с началом в окне [сейчас - 3 ч, сейчас + 5 мин]
const WINDOW_BEFORE_MS = 3 * 60 * 60 * 1000;
const WINDOW_AFTER_MS = 5 * 60 * 1000;
// Запись о матче живёт до 6 часов после начала
const KEEP_AFTER_KICKOFF_MS = 6 * 60 * 60 * 1000;
const WARN_EVERY_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10000;
// После ошибки лигу опрашиваем всё реже (4, 8, 16… минут, не больше часа): так просят правила OpenLigaDB
const MAX_BACKOFF_MS = 60 * 60 * 1000;
// Начало матча в источнике и у нас может расходиться (перенос, время из заглушки): ищем пару в пределах двух суток
const MAX_KICKOFF_DIFF_MS = 2 * 24 * 60 * 60 * 1000;

const inWindow = (m, nowMs) =>
  m.kickoffMs !== null && m.kickoffMs >= nowMs - WINDOW_BEFORE_MS && m.kickoffMs <= nowMs + WINDOW_AFTER_MS;

// Туры лиги, в которых сейчас есть матч в окне опроса
function roundsToPoll(league, nowMs) {
  return [...new Set(league.matches.filter(m => inWindow(m, nowMs)).map(m => m.round))].filter(Number.isInteger);
}

// Лиги, в которых есть матч в окне опроса. leagues: [{ name, matches: [{ kickoffMs }] }]
function leaguesToPoll(leagues, nowMs) {
  return leagues.filter(league => LIVE_CODES[league.name] && league.matches.some(m => inWindow(m, nowMs)));
}

// Ответ OpenLigaDB -> [{ home, away (названия-кандидаты), homeScore, awayScore, minute, status, dateMs }].
// status: 'in' | 'ft'. Пока счёт никто не внёс, матч пропускаем: 0:0 не выдумываем.
// Минуту матча источник не даёт, поэтому для идущего матча она пустая
function parseMatches(json, nowMs) {
  const events = [];
  for (const match of (Array.isArray(json) ? json : [])) {
    if (!match || !match.team1 || !match.team2) continue;
    const dateMs = Date.parse(match.matchDateTimeUTC) || null;
    if (dateMs === null || dateMs > nowMs) continue;

    const goals = Array.isArray(match.goals) ? match.goals : [];
    const results = Array.isArray(match.matchResults) ? match.matchResults : [];
    // Счёт только растёт, поэтому самый свежий — с наибольшей суммой голов. Серию пенальти (тип 5) не берём
    const scores = [
      ...goals.map(g => [g.scoreTeam1, g.scoreTeam2]),
      ...results.filter(r => r.resultTypeID !== 5).map(r => [r.pointsTeam1, r.pointsTeam2]),
    ].filter(([h, a]) => Number.isInteger(h) && Number.isInteger(a));
    if (scores.length === 0) continue;
    // Итог важнее голов: отменённый гол мог остаться в списке
    const final = match.matchIsFinished && results.find(r => r.resultTypeID === 2);
    const [homeScore, awayScore] = final
      ? [final.pointsTeam1, final.pointsTeam2]
      : scores.reduce((best, s) => (s[0] + s[1] >= best[0] + best[1] ? s : best));

    const names = t => [LIVE_TEAM_NAMES[t.teamName], t.teamName, t.shortName].filter(Boolean);
    events.push({
      home: names(match.team1),
      away: names(match.team2),
      homeScore,
      awayScore,
      minute: match.matchIsFinished ? 'FT' : '',
      status: match.matchIsFinished ? 'ft' : 'in',
      dateMs,
    });
  }
  return events;
}

// События источника -> записи по нашим матчам: Map matchId -> { home, away, minute, status, kickoffMs }.
// matches: [{ matchId, home, away, kickoffMs }]. Обе команды должны сопоставиться с нашими названиями
function mapEvents(events, matches) {
  const resolve = makeTeamResolver([...new Set(matches.flatMap(m => [m.home, m.away]))]);
  const resolveAny = names => {
    for (const name of names) {
      const team = resolve(name);
      if (team) return team;
    }
    return null;
  };

  const result = new Map();
  for (const event of events) {
    const home = resolveAny(event.home);
    const away = resolveAny(event.away);
    if (!home || !away) continue;

    const candidates = matches.filter(m => m.home === home && m.away === away && m.kickoffMs !== null);
    if (candidates.length === 0) continue;
    // Пара может встретиться несколько раз (Шотландия): берём матч с ближайшим началом
    candidates.sort((a, b) => Math.abs(a.kickoffMs - (event.dateMs ?? a.kickoffMs)) - Math.abs(b.kickoffMs - (event.dateMs ?? b.kickoffMs)));
    const match = candidates[0];
    if (event.dateMs !== null && Math.abs(match.kickoffMs - event.dateMs) > MAX_KICKOFF_DIFF_MS) continue;

    result.set(match.matchId, {
      home: event.homeScore, away: event.awayScore, minute: event.minute, status: event.status, kickoffMs: match.kickoffMs,
    });
  }
  return result;
}

// Хранилище живых счетов и опрос. getLeagues() -> [{ name, matches: [{ matchId, home, away, kickoffMs }] }]
function createLiveScores({ getLeagues, fetchJson, now = () => Date.now(), log = () => {} }) {
  const live = new Map();
  const warnedAt = new Map();
  const backoff = new Map(); // лига -> { delay, until }

  const warn = (leagueName, message) => {
    if (now() - (warnedAt.get(leagueName) || 0) < WARN_EVERY_MS) return;
    warnedAt.set(leagueName, now());
    log('WARN', `⚠️ Живой счёт ${leagueName}: ${message}`);
  };

  function prune() {
    for (const [matchId, entry] of live) {
      if (now() > entry.kickoffMs + KEEP_AFTER_KICKOFF_MS) live.delete(matchId);
    }
  }

  async function pollOnce() {
    prune();
    const leagues = leaguesToPoll(getLeagues(), now());
    for (const league of leagues) {
      const pause = backoff.get(league.name);
      if (pause && now() < pause.until) continue;
      try {
        for (const round of roundsToPoll(league, now())) {
          const json = await fetchJson(`${OPENLIGADB_BASE}/${LIVE_CODES[league.name]}/${SEASON}/${round}`);
          const roundMatches = league.matches.filter(m => m.round === round);
          const mapped = mapEvents(parseMatches(json, now()), roundMatches);
          for (const [matchId, entry] of mapped) live.set(matchId, entry);
        }
        backoff.delete(league.name);
      } catch (error) {
        const delay = Math.min((pause ? pause.delay : POLL_INTERVAL_MS) * 2, MAX_BACKOFF_MS);
        backoff.set(league.name, { delay, until: now() + delay });
        // Ошибки источника ничего не ломают: старые данные остаются, живой счёт просто не обновляется
        warn(league.name, error.message);
      }
    }
    return leagues.map(l => l.name);
  }

  // { home, away, minute, status } или null
  function get(matchId) {
    const entry = live.get(matchId);
    if (!entry || now() > entry.kickoffMs + KEEP_AFTER_KICKOFF_MS) return null;
    return { home: entry.home, away: entry.away, minute: entry.minute, status: entry.status };
  }

  let timer = null;
  function start() {
    if (timer) return;
    timer = setInterval(() => pollOnce().catch(() => {}), POLL_INTERVAL_MS);
    timer.unref();
  }

  return { pollOnce, get, start, _live: live };
}

async function fetchJsonWithTimeout(url) {
  const response = await fetch(url, { headers: { 'User-Agent': 'football-live-score-server/1.0' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

module.exports = { LIVE_CODES, POLL_INTERVAL_MS, leaguesToPoll, roundsToPoll, parseMatches, mapEvents, createLiveScores, fetchJsonWithTimeout };
