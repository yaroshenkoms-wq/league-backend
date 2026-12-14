const test = require('node:test');
const assert = require('node:assert');
const { parseOpenfootball, declaredMatches, normalizeExtraRows } = require('./openCalendar');

const TEXT = `= Austria | Bundesliga 2026/27

# Dates    Fri Jul 31 2026 - Sat Feb 27 2027 (211d)
# Matches  5

▪ Regular Season - 1
Fri Jul 31 2026
  17:00   TSV Hartberg  3-3 (0-2)  LASK Linz   
                  (Andrija RADULOVIC 46', 72', Jed Drew 77';
                   Sascha Horvath 7', Andres ANDRADE 58')
          1.FC Slovácko  0-1  Grazer AK   

▪ Regular Season - 19
Sun Dec 27
  14:30   SCR Altach   v   Rapid Wien   
Sat Feb 27
          WSG Tirol   v   Wolfsberger AC   
  9:05   Austria Wien   v   SV Ried   
`;

test('openfootball: туры, даты через Новый год, общее время группы матчей, счёт', () => {
  const matches = parseOpenfootball(TEXT, 2026);
  assert.strictEqual(matches.length, declaredMatches(TEXT));
  assert.deepStrictEqual(matches.map(m => [m.round, m.date, m.time, m.home, m.away, m.homeScore, m.awayScore]), [
    [1, '2026-07-31', '17:00', 'TSV Hartberg', 'LASK Linz', 3, 3],
    [1, '2026-07-31', '17:00', '1.FC Slovácko', 'Grazer AK', 0, 1],
    [19, '2026-12-27', '14:30', 'SCR Altach', 'Rapid Wien', null, null],
    [19, '2027-02-27', null, 'WSG Tirol', 'Wolfsberger AC', null, null],
    [19, '2027-02-27', '09:05', 'Austria Wien', 'SV Ried', null, null],
  ]);
});

test('football-data: из общего файла берётся только текущий сезон', () => {
  const rows = normalizeExtraRows([
    { Season: '2025/2026', Home: 'A', Away: 'B', HG: '1', AG: '0' },
    { Season: '2026/2027', Home: 'C', Away: 'D', HG: '2', AG: '2' },
  ], 2026);
  assert.deepStrictEqual(rows, [{ HomeTeam: 'C', AwayTeam: 'D', FTHG: '2', FTAG: '2' }]);
});
