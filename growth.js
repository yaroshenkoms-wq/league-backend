// Рост: приглашение друзей с бонусом, публичные лиги под большие события, сезонный рейтинг, значки и титулы.
// Всё лежит в отдельных полях и коллекциях, очки за прогнозы (points, pointsByLeague) не трогаются:
//   users/{uid}:  inviteCode, inviteBonus, inviteCount, events[], pointsBySeason{}, pointsByEvent{}
//   invites/{код}: { uid }                — кто владелец кода приглашения
//   referrals/{uid друга}: { inviterId, createdAt, rewarded } — один друг приглашается один раз
// Публичные лиги не хранят список участников в одном документе: участие — поле events у самого игрока,
// поэтому нет потолка в 200 человек, а рейтинг читает только верхние строки (индекс в firestore.indexes.json).
// Чата в публичных лигах нет: нужных адресов просто не существует.
const config = require('./growthConfig');
const logic = require('./growthLogic');

const DELETE_CHUNK = 400;

function registerGrowthRoutes(app, deps) {
  const { getDb, requireAuth, limiter, verifyToken, getAuthUser, getLeagues, FieldValue, log } = deps;
  const now = deps.now || (() => Date.now());
  const fail = (res, status, code, error) => res.status(status).json({ success: false, code, error });
  const increment = n => FieldValue.increment(n);

  // Игрок, которого можно считать: нужна подтверждённая почта (как для прогнозов)
  function requireVerified(req, res, next) {
    if (!req.user.email_verified) return fail(res, 403, 'email_not_verified', 'Подтвердите почту');
    next();
  }

  // Необязательный вход: рейтинг видно и гостю, а вошедшему добавляем «моё место»
  async function optionalUser(req) {
    const match = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (!match) return null;
    try {
      return await verifyToken(match[1]);
    } catch (e) {
      return null;
    }
  }

  // ---------- кеши ----------
  const cache = new Map();
  async function cached(key, ttl, load) {
    const hit = cache.get(key);
    if (hit && hit.expires > now()) return hit.value;
    const value = await load();
    cache.set(key, { value, expires: now() + ttl });
    return value;
  }

  let readyFlag = false;
  // Сезонные очки и очки событий в профилях полные только после пересчёта /api/recalculate?apply=1
  async function growthReady() {
    if (readyFlag) return true;
    const doc = await getDb().collection('meta').doc('leaderboard').get();
    readyFlag = doc.exists && doc.data().growthVersion >= 1;
    return readyFlag;
  }

  // ---------- приглашения ----------

  // Код приглашения игрока: создаётся один раз
  async function ensureInviteCode(uid) {
    const db = getDb();
    const userRef = db.collection('users').doc(uid);
    const snapshot = await userRef.get();
    const existing = snapshot.exists && snapshot.data().inviteCode;
    if (existing) return existing;
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = logic.makeRefCode();
      const inviteRef = db.collection('invites').doc(code);
      const created = await db.runTransaction(async tx => {
        if ((await tx.get(inviteRef)).exists) return false;
        tx.set(inviteRef, { uid, createdAt: new Date(now()) });
        tx.set(userRef, { inviteCode: code }, { merge: true });
        return true;
      });
      if (created) return code;
    }
    throw new Error('не удалось создать код приглашения');
  }

  // Начислить бонус, если все условия выполнены. Возвращает 'rewarded' | 'pending' | 'cap' | 'expired' | 'none'
  async function tryReward(inviteeId) {
    const db = getDb();
    const refDoc = await db.collection('referrals').doc(inviteeId).get();
    if (!refDoc.exists) return 'none';
    const referral = refDoc.data();
    if (referral.rewarded === true) return 'rewarded';
    if (referral.capped === true) return 'cap';

    const inviterRef = db.collection('users').doc(referral.inviterId);
    const inviter = await inviterRef.get();
    if (!inviter.exists) return 'none';

    const createdMs = referral.createdAt && referral.createdAt.toMillis ? referral.createdAt.toMillis() : Number(referral.createdAt) || 0;
    const auth = await getAuthUser(inviteeId);
    const predictions = await db.collection('predictions').where('userId', '==', inviteeId).limit(1).get();
    const refusal = logic.rewardRefusal({
      referral: { createdMs },
      state: {
        emailVerified: auth.emailVerified,
        hasPrediction: !predictions.empty,
        inviterBonusFriends: inviter.data().inviteCount || 0,
      },
      nowMs: now(),
    });
    if (refusal === 'expired') return 'expired';
    if (refusal === 'cap') {
      await refDoc.ref.update({ capped: true });
      return 'cap';
    }
    if (refusal) return 'pending';

    // Ещё раз внутри транзакции: бонус один раз и не выше потолка, даже при параллельных запросах
    return db.runTransaction(async tx => {
      const [r, i] = await Promise.all([tx.get(refDoc.ref), tx.get(inviterRef)]);
      if (!r.exists || r.data().rewarded === true) return 'rewarded';
      if ((i.data().inviteCount || 0) >= config.MAX_BONUS_FRIENDS) {
        tx.update(refDoc.ref, { capped: true });
        return 'cap';
      }
      tx.update(inviterRef, { inviteBonus: increment(config.BONUS_PER_FRIEND), inviteCount: increment(1) });
      tx.update(refDoc.ref, { rewarded: true, rewardedAt: new Date(now()) });
      return 'rewarded';
    });
  }

  // Друг принял приглашение. Ответ всегда success: клиенту не нужно знать причину отказа (и подбирать обход)
  app.post('/api/growth/referral', limiter, requireAuth, async (req, res) => {
    const ref = logic.normalizeRef(req.body?.ref);
    if (!ref) return res.json({ success: true, status: 'ignored' });
    try {
      const db = getDb();
      const uid = req.user.uid;
      const invite = await db.collection('invites').doc(ref).get();
      const auth = await getAuthUser(uid);
      const refusal = logic.referralRefusal({
        invitee: { uid, emailVerified: auth.emailVerified, createdMs: auth.createdMs },
        inviterId: invite.exists ? invite.data().uid : null,
        nowMs: now(),
      });
      if (refusal) return res.json({ success: true, status: 'ignored', reason: refusal });

      const refDoc = db.collection('referrals').doc(uid);
      const created = await db.runTransaction(async tx => {
        if ((await tx.get(refDoc)).exists) return false;
        tx.set(refDoc, { inviterId: invite.data().uid, createdAt: new Date(now()), rewarded: false });
        return true;
      });
      log('INFO', `[${uid}] Приглашение принято: ${created ? 'новое' : 'уже было'}`);
      res.json({ success: true, status: await tryReward(uid) });
    } catch (e) {
      log('ERROR', `Ошибка приглашения: ${e.message}`);
      fail(res, 500, 'server_error', 'Не удалось принять приглашение');
    }
  });

  // Проверить, не пора ли начислить бонус за меня (после первого прогноза друга)
  app.post('/api/growth/referral/check', limiter, requireAuth, async (req, res) => {
    try {
      res.json({ success: true, status: await tryReward(req.user.uid) });
    } catch (e) {
      log('ERROR', `Ошибка проверки приглашения: ${e.message}`);
      fail(res, 500, 'server_error', 'Не удалось проверить приглашение');
    }
  });

  // ---------- мои достижения ----------

  async function myPredictions(uid) {
    const index = await cached('match-index', 5 * 60 * 1000, async () => logic.createMatchIndex(getLeagues()));
    const snapshot = await getDb().collection('predictions').where('userId', '==', uid).get();
    return snapshot.docs.map(doc => {
      const p = doc.data();
      return {
        processed: p.processed === true,
        points: p.points || 0,
        homeScore: p.homeScore,
        awayScore: p.awayScore,
        actualHomeScore: p.actualHomeScore,
        actualAwayScore: p.actualAwayScore,
        joker: p.joker === true,
        league: p.league,
        round: p.round,
        kickoffMs: index.get(p.matchId)?.kickoffMs ?? null,
      };
    });
  }

  app.get('/api/growth/me', limiter, requireAuth, async (req, res) => {
    try {
      const uid = req.user.uid;
      // Если друг уже сыграл — бонус пригласившему начисляется при открытии экрана (и у друга, и у пригласившего)
      if (req.user.email_verified) {
        await tryReward(uid).catch(() => {});
        // Друзья, которых я позвал и которые ещё не сыграли: проверяем не больше 10 за раз
        const pending = await getDb().collection('referrals').where('inviterId', '==', uid).where('rewarded', '==', false).limit(10).get();
        for (const doc of pending.docs) await tryReward(doc.id).catch(() => {});
      }
      const inviteCode = req.user.email_verified ? await ensureInviteCode(uid) : null;

      const userDoc = await getDb().collection('users').doc(uid).get();
      const user = userDoc.exists ? userDoc.data() : {};
      const sizes = await cached('round-sizes', 5 * 60 * 1000, async () => logic.roundSizes(getLeagues()));
      const predictions = await cached(`me:${uid}`, 60 * 1000, () => myPredictions(uid));
      const points = user.points || 0;
      const invited = user.inviteCount || 0;
      const events = (user.events || []).filter(id => logic.eventById(id));

      res.json({
        success: true,
        inviteCode,
        bonus: user.inviteBonus || 0,
        invited,
        bonusPerFriend: config.BONUS_PER_FRIEND,
        maxBonusFriends: config.MAX_BONUS_FRIENDS,
        points,
        title: logic.titleFor(points),
        badges: logic.computeBadges({ predictions, sizes, points, invited, events: events.length }),
        events,
        season: { key: logic.seasonKey(now()), label: logic.seasonLabel(logic.seasonKey(now())), points: user.pointsBySeason?.[logic.seasonKey(now())] || 0 },
      });
    } catch (e) {
      log('ERROR', `Ошибка достижений: ${e.message}`);
      fail(res, 500, 'server_error', 'Не удалось загрузить достижения');
    }
  });

  // ---------- рейтинги: сезон и события ----------

  // Верх рейтинга по полю очков (индекс по полю создаётся Firestore сам). rows: [{ userId, username, points }]
  async function topBySeason(key) {
    const snapshot = await getDb().collection('users').orderBy(`pointsBySeason.${key}`, 'desc').limit(config.BOARD_SIZE).get();
    return snapshot.docs.map(doc => ({ userId: doc.id, username: doc.data().username || 'User', points: doc.data().pointsBySeason?.[key] || 0 }));
  }

  // Участники события с наибольшими очками. Нужен составной индекс (firestore.indexes.json);
  // пока его нет — читаем всех участников и сортируем у себя (для небольших событий это нормально)
  async function topByEvent(eventId) {
    const field = `pointsByEvent.${eventId}`;
    const members = getDb().collection('users').where('events', 'array-contains', eventId);
    let docs;
    try {
      docs = (await members.orderBy(field, 'desc').limit(config.BOARD_SIZE).get()).docs;
    } catch (e) {
      log('WARN', `Нет индекса для рейтинга события ${eventId}, читаем участников без сортировки в базе: ${e.message}`);
      docs = (await members.limit(2000).get()).docs;
    }
    const rows = docs.map(doc => ({ userId: doc.id, username: doc.data().username || 'User', points: doc.data().pointsByEvent?.[eventId] || 0 }));
    rows.sort((a, b) => b.points - a.points || a.username.localeCompare(b.username));
    return rows.slice(0, config.BOARD_SIZE);
  }

  // Моё место, если меня нет среди верхних строк: сколько участников с большим числом очков + 1
  async function placeOutsideTop(query, field, myPoints) {
    try {
      const snapshot = await query.where(field, '>', myPoints).count().get();
      return snapshot.data().count + 1;
    } catch (e) {
      return null;
    }
  }

  function withMe(rows, uid, myPoints, outsideRank) {
    const ranked = logic.rankRows(rows);
    const mine = ranked.find(row => row.userId === uid);
    if (mine) return { leaderboard: ranked, me: { rank: mine.rank, points: mine.points } };
    return { leaderboard: ranked, me: outsideRank ? { rank: outsideRank, points: myPoints } : null };
  }

  // Сезонный рейтинг: тот же вид ответа, что у /api/leaderboard (leaderboard: [{ userId, username, points, rank }])
  app.get('/api/growth/season', limiter, async (req, res) => {
    try {
      const key = logic.seasonKey(now());
      const season = { key, label: logic.seasonLabel(key) };
      if (!(await growthReady())) return res.json({ success: true, ready: false, season, leaderboard: [] });
      const rows = await cached(`season:${key}`, config.BOARD_TTL_MS, () => topBySeason(key));
      const user = await optionalUser(req);
      let outside = null;
      let myPoints = 0;
      if (user && !rows.some(row => row.userId === user.uid)) {
        const doc = await getDb().collection('users').doc(user.uid).get();
        myPoints = doc.exists ? doc.data().pointsBySeason?.[key] || 0 : 0;
        if (myPoints > 0) outside = await placeOutsideTop(getDb().collection('users'), `pointsBySeason.${key}`, myPoints);
      }
      const result = withMe(rows, user?.uid, myPoints, outside);
      res.json({
        success: true,
        ready: true,
        season,
        leaderboard: result.leaderboard,
        me: result.me ? { ...result.me, title: logic.seasonTitleFor(result.me.rank) } : null,
      });
    } catch (e) {
      log('ERROR', `Ошибка сезонного рейтинга: ${e.message}`);
      fail(res, 500, 'server_error', 'Не удалось загрузить рейтинг');
    }
  });

  async function memberCount(eventId) {
    return cached(`count:${eventId}`, config.COUNT_TTL_MS, async () => {
      try {
        const snapshot = await getDb().collection('users').where('events', 'array-contains', eventId).count().get();
        return snapshot.data().count;
      } catch (e) {
        return null;
      }
    });
  }

  function eventView(event, joined, members) {
    return {
      id: event.id,
      name: event.name,
      kind: event.kind,
      league: event.league,
      status: logic.eventStatus(event, now()),
      members,
      joined,
    };
  }

  app.get('/api/growth/events', limiter, async (req, res) => {
    try {
      const user = await optionalUser(req);
      let mine = [];
      if (user) {
        const doc = await getDb().collection('users').doc(user.uid).get();
        mine = doc.exists ? doc.data().events || [] : [];
      }
      const events = [];
      for (const event of config.EVENTS) events.push(eventView(event, mine.includes(event.id), await memberCount(event.id)));
      res.json({ success: true, events });
    } catch (e) {
      log('ERROR', `Ошибка списка событий: ${e.message}`);
      fail(res, 500, 'server_error', 'Не удалось загрузить события');
    }
  });

  app.post('/api/growth/events/:id/join', limiter, requireAuth, requireVerified, async (req, res) => {
    const event = logic.eventById(req.params.id);
    if (!event) return fail(res, 404, 'not_found', 'Событие не найдено');
    if (logic.eventStatus(event, now()) === 'finished') return fail(res, 400, 'event_finished', 'Событие завершено');
    try {
      const db = getDb();
      const ref = db.collection('users').doc(req.user.uid);
      const result = await db.runTransaction(async tx => {
        const doc = await tx.get(ref);
        const data = doc.exists ? doc.data() : {};
        const events = data.events || [];
        if (events.includes(event.id)) return { already: true };
        if (events.length >= config.MAX_EVENTS_PER_USER) return { error: 'too_many_events' };
        // Очки по матчам события уже копятся у всех игроков (pointsByEvent): вступивший сразу видит свои
        tx.set(ref, { events: [...events, event.id], pointsByEvent: { [event.id]: data.pointsByEvent?.[event.id] || 0 } }, { merge: true });
        return { joined: true };
      });
      if (result.error) return fail(res, 400, result.error, 'Слишком много событий');
      cache.delete(`count:${event.id}`);
      res.json({ success: true, event: eventView(event, true, await memberCount(event.id)) });
    } catch (e) {
      log('ERROR', `Ошибка вступления в событие: ${e.message}`);
      fail(res, 500, 'server_error', 'Не удалось вступить');
    }
  });

  app.post('/api/growth/events/:id/leave', limiter, requireAuth, async (req, res) => {
    const event = logic.eventById(req.params.id);
    if (!event) return fail(res, 404, 'not_found', 'Событие не найдено');
    try {
      const db = getDb();
      const ref = db.collection('users').doc(req.user.uid);
      await db.runTransaction(async tx => {
        const doc = await tx.get(ref);
        if (!doc.exists) return;
        tx.update(ref, { events: (doc.data().events || []).filter(id => id !== event.id) });
      });
      cache.delete(`count:${event.id}`);
      res.json({ success: true });
    } catch (e) {
      log('ERROR', `Ошибка выхода из события: ${e.message}`);
      fail(res, 500, 'server_error', 'Не удалось выйти');
    }
  });

  app.get('/api/growth/events/:id/leaderboard', limiter, async (req, res) => {
    const event = logic.eventById(req.params.id);
    if (!event) return fail(res, 404, 'not_found', 'Событие не найдено');
    try {
      if (!(await growthReady())) {
        return res.json({ success: true, ready: false, event: eventView(event, false, null), leaderboard: [] });
      }
      const rows = await cached(`board:${event.id}`, config.BOARD_TTL_MS, () => topByEvent(event.id));
      const user = await optionalUser(req);
      let joined = false;
      let outside = null;
      let myPoints = 0;
      if (user) {
        const doc = await getDb().collection('users').doc(user.uid).get();
        const data = doc.exists ? doc.data() : {};
        joined = (data.events || []).includes(event.id);
        myPoints = data.pointsByEvent?.[event.id] || 0;
        if (joined && !rows.some(row => row.userId === user.uid)) {
          const members = getDb().collection('users').where('events', 'array-contains', event.id);
          outside = await placeOutsideTop(members, `pointsByEvent.${event.id}`, myPoints);
        }
      }
      const result = withMe(rows, user?.uid, myPoints, outside);
      res.json({
        success: true,
        ready: true,
        event: eventView(event, joined, await memberCount(event.id)),
        leaderboard: result.leaderboard,
        me: joined ? result.me : null,
      });
    } catch (e) {
      log('ERROR', `Ошибка рейтинга события: ${e.message}`);
      fail(res, 500, 'server_error', 'Не удалось загрузить рейтинг');
    }
  });
}

// При удалении аккаунта: код приглашения, принятые приглашения (мои и те, где я пригласивший).
// Поля профиля (бонус, события, очки сезона) уходят вместе с документом пользователя
async function deleteGrowthData(db, uid) {
  const userDoc = await db.collection('users').doc(uid).get();
  const code = userDoc.exists && userDoc.data().inviteCode;
  if (code) await db.collection('invites').doc(code).delete();
  await db.collection('referrals').doc(uid).delete();
  let deleted = 0;
  for (;;) {
    const snapshot = await db.collection('referrals').where('inviterId', '==', uid).limit(DELETE_CHUNK).get();
    if (snapshot.empty) break;
    const batch = db.batch();
    snapshot.docs.forEach(doc => batch.delete(doc.ref));
    await batch.commit();
    deleted += snapshot.size;
    if (snapshot.size < DELETE_CHUNK) break;
  }
  return deleted;
}

module.exports = { registerGrowthRoutes, deleteGrowthData };
