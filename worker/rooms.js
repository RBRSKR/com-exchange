// 같이 하는 게임 방 (오목, 가위바위보). 판돈은 방에 맡겨 두었다가 이긴 사람이 95%를 가져간다.
// 실시간 연결 대신 화면이 몇 초마다 방 상태를 다시 읽는다. 시간 초과는 누가 방을 읽을 때 판정한다.
import pvp from '../lib/pvp.js';

const GAME_NAME = { gomoku: '오목', rps: '가위바위보' };
const ACTIVE = "('open','playing')";

export const roomSchema = (db) => [
  db.prepare(`CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, game TEXT NOT NULL, season TEXT NOT NULL, host TEXT NOT NULL, guest TEXT,
    stake INTEGER NOT NULL, status TEXT NOT NULL, state TEXT NOT NULL, ver INTEGER NOT NULL DEFAULT 0, winner TEXT, deadline INTEGER NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`),
  db.prepare('CREATE INDEX IF NOT EXISTS rooms_season ON rooms(season, status)'),
];

// 방에 맡겨 둔 칩 (랭킹 점수에 포함)
export async function heldChips(db, season) {
  const { results } = await db.prepare(`SELECT host, guest, stake, status FROM rooms WHERE season = ? AND status IN ${ACTIVE}`).bind(season).all();
  const m = new Map(), add = (c, v) => c && m.set(c, (m.get(c) || 0) + v);
  for (const r of results) { add(r.host, r.stake); if (r.status === 'playing') add(r.guest, r.stake); }
  return m;
}

const roomId = (rng) => { const A = '23456789abcdefghjkmnpqrstuvwxyz'; let s = ''; for (let i = 0; i < 8; i++) s += A[rng.int(A.length)]; return s; };

export async function handleRooms(path, request, ctx) {
  const { db, now, url, rng, fail, body, getPlayer, requirePlayable, season, MIN_BET } = ctx;
  const nickOf = async (codes) => {
    const list = [...new Set(codes.filter(Boolean))]; if (!list.length) return {};
    const { results } = await db.prepare(`SELECT code, nick FROM players WHERE code IN (${list.map(() => '?').join(',')})`).bind(...list).all();
    return Object.fromEntries(results.map((r) => [r.code, r.nick]));
  };
  const credit = (code, n) => db.prepare('UPDATE players SET chips = chips + ?, updated_at = ? WHERE code = ?').bind(n, now, code).run();
  const log = (code, game, bet, payout, detail) => db.prepare('INSERT INTO plays (code, at, game, bet, payout, detail) VALUES (?, ?, ?, ?, ?, ?)').bind(code, now, game, bet, payout, JSON.stringify(detail)).run();

  // 방을 끝낸다. ver가 그대로일 때만 (두 번 정산 방지). winner: 'host'|'guest'|null(무승부·취소 → 환불)
  async function finish(room, state, winner, reason) {
    const r = await db.prepare("UPDATE rooms SET status = 'done', state = ?, winner = ?, ver = ver + 1, updated_at = ? WHERE id = ? AND ver = ? AND status IN " + ACTIVE)
      .bind(JSON.stringify(state), winner ? winner + ':' + reason : 'draw:' + reason, now, room.id, room.ver).run();
    if (!r.meta || r.meta.changes !== 1) return false;
    const players = room.status === 'playing' ? ['host', 'guest'] : ['host'];
    for (const w of players) {
      const code = room[w], pay = winner ? (w === winner ? pvp.winPrize(room.stake) : 0) : room.stake;
      if (pay) await credit(code, pay);
      if (room.status === 'playing') await log(code, 'pvp-' + room.game, room.stake, pay, { room: room.id, result: winner ? (w === winner ? 'win' : 'lose') : 'draw', reason });
    }
    return true;
  }

  // 시간 초과 처리
  async function settleTimeouts(room) {
    if (!['open', 'playing'].includes(room.status) || now < room.deadline) return room;
    const st = JSON.parse(room.state);
    if (room.status === 'open') await finish(room, st, null, 'expired');
    else {
      const late = pvp.waitingOn(room.game, st);
      if (late.length === 1) await finish(room, st, late[0] === 'host' ? 'guest' : 'host', 'timeout');
      else await finish(room, st, null, 'timeout');
    }
    return db.prepare('SELECT * FROM rooms WHERE id = ?').bind(room.id).first();
  }

  async function view(room, me) {
    const names = await nickOf([room.host, room.guest]);
    const side = me === room.host ? 'host' : me === room.guest ? 'guest' : null;
    const st = JSON.parse(room.state), done = room.status === 'done';
    const [wSide, reason] = (room.winner || '').split(':');
    return {
      id: room.id, game: room.game, gameName: GAME_NAME[room.game], stake: room.stake, prize: pvp.winPrize(room.stake), status: room.status,
      host: names[room.host] || '?', guest: room.guest ? names[room.guest] || '?' : null, me: side,
      state: done ? (room.game === 'rps' ? { rounds: st.rounds } : st) : pvp.viewState(room.game, st, side),
      deadline: room.deadline, now, ver: room.ver,
      result: done ? { winner: wSide === 'draw' ? null : wSide, reason } : null,
    };
  }
  const myActive = (code) => db.prepare(`SELECT * FROM rooms WHERE (host = ?1 OR guest = ?1) AND status IN ${ACTIVE} ORDER BY created_at DESC LIMIT 1`).bind(code).first();

  if (path === '/rooms' && request.method === 'GET') {
    const code = url.searchParams.get('code');
    const { results } = await db.prepare(`SELECT * FROM rooms WHERE season = ? AND status IN ${ACTIVE} ORDER BY created_at DESC LIMIT 40`).bind(season.id).all();
    const live = [];
    for (const r of results) { const x = await settleTimeouts(r); if (x.status !== 'done') live.push(x); }
    const names = await nickOf(live.flatMap((r) => [r.host, r.guest]));
    let mine = null;
    if (code) { const p = await getPlayer(db, code); const r = await myActive(p.code); if (r) mine = r.id; }
    return {
      mine, rooms: live.map((r) => ({ id: r.id, game: r.game, gameName: GAME_NAME[r.game], stake: r.stake, prize: pvp.winPrize(r.stake), status: r.status, host: names[r.host], guest: r.guest ? names[r.guest] : null })),
      fee: pvp.FEE_PCT, timeout: pvp.TIMEOUT,
    };
  }

  if (path === '/room' && request.method === 'GET') {
    const p = await getPlayer(db, url.searchParams.get('code'));
    let room = await db.prepare('SELECT * FROM rooms WHERE id = ?').bind(String(url.searchParams.get('id') || '')).first();
    if (!room) fail('없는 방이에요.', 404);
    room = await settleTimeouts(room);
    return view(room, p.code);
  }

  if (request.method !== 'POST') fail('없는 주소예요.', 404);
  const q = await body(request), p = await getPlayer(db, q.code);
  requirePlayable(p, now);

  if (path === '/room/create') {
    if (!GAME_NAME[q.game]) fail('없는 게임이에요.');
    const stake = q.stake;
    if (!Number.isInteger(stake) || stake < MIN_BET) fail('판돈은 최소 ' + MIN_BET + '칩이에요.');
    if (stake > p.chips) fail('칩이 부족해요.');
    const cur = await myActive(p.code); if (cur) { const x = await settleTimeouts(cur); if (x.status !== 'done') fail('이미 들어가 있는 방이 있어요. 그 방을 먼저 끝내 주세요.'); }
    const pay = await db.prepare("UPDATE players SET chips = chips - ?1, updated_at = ?2 WHERE code = ?3 AND chips >= ?1 AND status = 'ok'").bind(stake, now, p.code).run();
    if (!pay.meta || pay.meta.changes !== 1) fail('칩이 부족해요.', 409);
    const id = roomId(rng);
    await db.prepare("INSERT INTO rooms (id, game, season, host, stake, status, state, deadline, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)")
      .bind(id, q.game, season.id, p.code, stake, JSON.stringify(pvp.newState(q.game)), now + pvp.OPEN_TTL, now, now).run();
    return view(await db.prepare('SELECT * FROM rooms WHERE id = ?').bind(id).first(), p.code);
  }

  let room = await db.prepare('SELECT * FROM rooms WHERE id = ?').bind(String(q.id || '')).first();
  if (!room) fail('없는 방이에요.', 404);
  room = await settleTimeouts(room);

  if (path === '/room/join') {
    if (room.status !== 'open') fail('이미 시작했거나 닫힌 방이에요.');
    if (room.host === p.code) fail('내가 만든 방이에요. 상대를 기다려 주세요.');
    if (room.stake > p.chips) fail('칩이 부족해요. 판돈은 ' + room.stake + '칩이에요.');
    const cur = await myActive(p.code); if (cur) { const x = await settleTimeouts(cur); if (x.status !== 'done') fail('이미 들어가 있는 방이 있어요. 그 방을 먼저 끝내 주세요.'); }
    const pay = await db.prepare("UPDATE players SET chips = chips - ?1, updated_at = ?2 WHERE code = ?3 AND chips >= ?1 AND status = 'ok'").bind(room.stake, now, p.code).run();
    if (!pay.meta || pay.meta.changes !== 1) fail('칩이 부족해요.', 409);
    const r = await db.prepare("UPDATE rooms SET guest = ?, status = 'playing', ver = ver + 1, deadline = ?, updated_at = ? WHERE id = ? AND ver = ? AND status = 'open'")
      .bind(p.code, now + pvp.TIMEOUT[room.game], now, room.id, room.ver).run();
    if (!r.meta || r.meta.changes !== 1) { await credit(p.code, room.stake); fail('다른 사람이 먼저 들어갔어요.', 409); }
    return view(await db.prepare('SELECT * FROM rooms WHERE id = ?').bind(room.id).first(), p.code);
  }

  if (path === '/room/cancel') {
    if (room.host !== p.code) fail('방장만 방을 닫을 수 있어요.', 403);
    if (room.status !== 'open') fail('이미 시작한 방은 닫을 수 없어요. 오목은 "기권"을 눌러 주세요.');
    await finish(room, JSON.parse(room.state), null, 'cancelled');
    return view(await db.prepare('SELECT * FROM rooms WHERE id = ?').bind(room.id).first(), p.code);
  }

  const side = room.host === p.code ? 'host' : room.guest === p.code ? 'guest' : null;
  if (!side) fail('이 방의 참가자가 아니에요.', 403);
  if (room.status !== 'playing') fail(room.status === 'open' ? '상대가 아직 안 들어왔어요.' : '이미 끝난 판이에요.');

  if (path === '/room/resign') {
    await finish(room, JSON.parse(room.state), side === 'host' ? 'guest' : 'host', 'resign');
    return view(await db.prepare('SELECT * FROM rooms WHERE id = ?').bind(room.id).first(), p.code);
  }

  if (path === '/room/move') {
    const st = JSON.parse(room.state);
    const res = room.game === 'gomoku' ? pvp.gomokuMove(st, side, q.x, q.y) : pvp.rpsMove(st, side, q.choice);
    if (res.done) {
      if (!(await finish(room, res.state, res.winner, res.winner ? 'win' : 'draw'))) fail('상대와 동시에 진행됐어요. 다시 시도해 주세요.', 409);
    } else {
      // 오목은 매 수마다, 가위바위보는 새 판(비김)일 때만 시간을 다시 잰다
      const deadline = room.game === 'gomoku' || res.tie ? now + pvp.TIMEOUT[room.game] : room.deadline;
      const r = await db.prepare('UPDATE rooms SET state = ?, ver = ver + 1, deadline = ?, updated_at = ? WHERE id = ? AND ver = ?')
        .bind(JSON.stringify(res.state), deadline, now, room.id, room.ver).run();
      if (!r.meta || r.meta.changes !== 1) fail('상대와 동시에 진행됐어요. 다시 시도해 주세요.', 409);
    }
    return view(await db.prepare('SELECT * FROM rooms WHERE id = ?').bind(room.id).first(), p.code);
  }
  fail('없는 주소예요.', 404);
}
