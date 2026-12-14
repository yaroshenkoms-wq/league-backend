// Настройки роста: бонус за друзей, публичные лиги под большие события, значки и титулы.
// Это единственный файл, который правят, чтобы добавить событие или поменять суммы.

// ============ БОНУС ЗА ПРИГЛАШЁННЫХ ДРУЗЕЙ ============

// Очков пригласившему за каждого нового друга (для сравнения: точный счёт = 3 очка)
const BONUS_PER_FRIEND = 3;
// За сколько друзей начисляется бонус: потолок 10 друзей = 30 очков за всё время
const MAX_BONUS_FRIENDS = 10;
// Приглашённый должен принять приглашение не позже чем через столько дней после создания аккаунта
const REFERRAL_ACCOUNT_MAX_AGE_DAYS = 7;
// Если у друга за столько дней после принятия приглашения не появился подтверждённый прогноз, бонус не начисляется
const REFERRAL_REWARD_WINDOW_DAYS = 30;

// ============ ПУБЛИЧНЫЕ ЛИГИ (СОБЫТИЯ) ============

// id — только латиница и цифры (входит в имя поля в Firestore).
// league — название лиги из LEAGUES в server.js; очки события считаются только по её матчам.
// Необязательно сужают набор матчей: pairs — пары клубов (дерби), fromRound/toRound — туры, from/to — даты начала матчей.
// from/to (даты, UTC) задают и «жизнь» события: до from — скоро, после to — завершено, вступить уже нельзя.
const EVENTS = [
  { id: 'ucl2627', kind: 'tournament', name: 'Champions League', league: 'Champions League', from: '2026-09-01', to: '2027-06-15' },
  { id: 'uel2627', kind: 'tournament', name: 'Europa League', league: 'Europa League', from: '2026-09-01', to: '2027-06-01' },
  { id: 'uecl2627', kind: 'tournament', name: 'Conference League', league: 'Conference League', from: '2026-09-01', to: '2027-06-01' },
  { id: 'nl2627', kind: 'tournament', name: 'Nations League', league: 'Nations League', from: '2026-09-01', to: '2027-07-01' },
  { id: 'clasico2627', kind: 'derby', name: 'El Clásico', league: 'La Liga', pairs: [['FC Barcelona', 'Real Madrid']], from: '2026-08-01', to: '2027-06-15' },
  { id: 'klassiker2627', kind: 'derby', name: 'Der Klassiker', league: 'Bundesliga', pairs: [['Bayern', 'Dortmund']], from: '2026-08-01', to: '2027-06-15' },
  { id: 'oldfirm2627', kind: 'derby', name: 'Old Firm', league: 'Scottish Premiership', pairs: [['Celtic', 'Rangers']], from: '2026-07-01', to: '2027-06-15' },
];

// Сколько событий может выбрать один игрок
const MAX_EVENTS_PER_USER = 10;
// Сколько строк в публичном рейтинге (остальные видят своё место отдельной строкой)
const BOARD_SIZE = 100;
// Кеш рейтингов и числа участников (чтобы не читать базу на каждый запрос)
const BOARD_TTL_MS = 60 * 1000;
const COUNT_TTL_MS = 10 * 60 * 1000;

// ============ СЕЗОН ============

// Сезон начинается 1 июля (в Шотландии первые матчи уже в конце июля)
const SEASON_START_MONTH = 6; // июль, месяцы с 0

// ============ ТИТУЛЫ (по общим очкам за прогнозы) ============

const TITLES = [
  { id: 'rookie', min: 0 },
  { id: 'fan', min: 20 },
  { id: 'analyst', min: 60 },
  { id: 'pundit', min: 150 },
  { id: 'oracle', min: 400 },
];

module.exports = {
  BONUS_PER_FRIEND,
  MAX_BONUS_FRIENDS,
  REFERRAL_ACCOUNT_MAX_AGE_DAYS,
  REFERRAL_REWARD_WINDOW_DAYS,
  EVENTS,
  MAX_EVENTS_PER_USER,
  BOARD_SIZE,
  BOARD_TTL_MS,
  COUNT_TTL_MS,
  SEASON_START_MONTH,
  TITLES,
};
