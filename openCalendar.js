// Календари лиг, которых нет на fixturedownload.com: открытый набор openfootball (CC0, без ограничений).
// Счета этих лиг берём из football-data.co.uk: набор openfootball обновляется редко.
// Результат — строки того же вида, что отдаёт fixturedownload, чтобы синхронизация работала с ними одинаково.

const OPENFOOTBALL_BASE = 'https://raw.githubusercontent.com/openfootball';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const ROUND = /^▪ .*?(\d+)\s*$/;
const DAY = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([A-Z][a-z]{2}) (\d{1,2})(?: (\d{4}))?\s*$/;
// "  17:00   Grazer AK   v   FC Salzburg" или "  FC Zürich  3-1 (1-0)  FC Thun"; строки в скобках — авторы голов
const MATCH = /^\s+(?:(\d{1,2}:\d{2})\s+)?([^\s(].*?)\s+(?:v|(\d+)-(\d+)(?:\s+\(\d+-\d+\))?)\s{2,}(\S.*?)\s*$/;

// Текст openfootball -> [{ round, date: 'YYYY-MM-DD', time: 'HH:MM' | null, home, away, homeScore, awayScore }].
// Время — местное; указано один раз для группы матчей. season — год начала сезона
function parseOpenfootball(text, season) {
  const matches = [];
  let round = null;
  let date = null;
  let time = null;
  for (const line of String(text).split(/\r?\n/)) {
    let m = ROUND.exec(line);
    if (m) {
      round = Number(m[1]);
      date = null;
      continue;
    }
    m = DAY.exec(line);
    if (m) {
      const month = MONTHS.indexOf(m[1]);
      if (month < 0) throw new Error(`openfootball: непонятная дата "${line.trim()}"`);
      const year = m[3] ? Number(m[3]) : month >= 6 ? season : season + 1;
      date = `${year}-${String(month + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
      time = null;
      continue;
    }
    m = MATCH.exec(line);
    if (!m) continue;
    if (round === null || date === null) throw new Error(`openfootball: матч без тура или даты "${line.trim()}"`);
    if (m[1]) time = m[1].padStart(5, '0');
    matches.push({
      round, date, time, home: m[2], away: m[5],
      homeScore: m[3] === undefined ? null : Number(m[3]),
      awayScore: m[4] === undefined ? null : Number(m[4]),
    });
  }
  return matches;
}

// Сколько матчей обещает заголовок файла ("# Matches  132"): защита от изменившегося формата
function declaredMatches(text) {
  const m = /^# Matches\s+(\d+)/m.exec(String(text));
  return m ? Number(m[1]) : null;
}

// Таблица football-data "дополнительных" лиг (все сезоны в одном файле) -> строки в обычном виде
function normalizeExtraRows(rows, season) {
  return rows
    .filter(r => r.Season === `${season}/${season + 1}`)
    .map(r => ({ HomeTeam: r.Home, AwayTeam: r.Away, FTHG: r.HG, FTAG: r.AG }));
}

module.exports = { OPENFOOTBALL_BASE, parseOpenfootball, declaredMatches, normalizeExtraRows };
