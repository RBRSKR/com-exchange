// COM 카지노 API (Cloudflare Worker + D1)
// 손님: 입장 코드로 칩을 받아 게임. 칩은 COM으로 바꿀 수 없고, 매주 랭킹 1~3등이 상품을 받는다.
// 관리자: GitHub 토큰(저장소 쓰기 권한)으로 인증해 입장 코드를 만든다.
import games from '../lib/games.js';
import pvp from '../lib/pvp.js';
import { roomSchema, heldChips, handleRooms } from './rooms.js';

const DAY = 86400000, KST = 9 * 3600000;
const CODE_ABC = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const MIN_BET = 10;

export function config(env) {
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  // 상금: 등수별 고정 COM (예: "100000" = 1등만 10만 COM)
  const prizes = String(env.PRIZES || '100000').split(',').map(Number).filter((x) => x > 0);
  return { fee: num(env.ENTRY_FEE, 1000), chips: num(env.ENTRY_CHIPS, 10000), maxEntries: num(env.MAX_ENTRIES, 3), prizes, minBet: MIN_BET };
}

// 시즌: 월요일 00:00 ~ 일요일 22:00 (KST). 일요일 22:00~자정은 정산 시간(게임 불가), 그때 만든 코드는 다음 시즌.
export function seasonInfo(now) {
  const k = now + KST, day = Math.floor(k / DAY), dow = (day + 3) % 7; // 0 = 월요일 (1970-01-01은 목요일)
  let monday = day - dow;
  const closeAt = (monday + 6) * DAY + 22 * 3600000 - KST, nextStart = (monday + 7) * DAY - KST;
  const settling = now >= closeAt && now < nextStart;
  if (settling) monday += 7; // 새 코드는 다음 시즌
  const start = monday * DAY - KST, end = (monday + 6) * DAY + 22 * 3600000 - KST;
  const id = new Date(start + KST).toISOString().slice(0, 10);
  return { id, start, end, open: now >= start && now < end, settling };
}

class ApiError extends Error { constructor(msg, status) { super(msg); this.status = status || 400; } }
const fail = (m, s) => { throw new ApiError(m, s); };

let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS players (code TEXT PRIMARY KEY, nick TEXT NOT NULL, season TEXT NOT NULL, chips INTEGER NOT NULL,
      entries INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'ok', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, bj TEXT)`),
    db.prepare('CREATE INDEX IF NOT EXISTS players_season ON players(season)'),
    db.prepare(`CREATE TABLE IF NOT EXISTS plays (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL, at INTEGER NOT NULL, game TEXT NOT NULL,
      bet INTEGER NOT NULL, payout INTEGER NOT NULL, detail TEXT)`),
    db.prepare('CREATE INDEX IF NOT EXISTS plays_code ON plays(code)'),
    ...roomSchema(db),
    db.prepare('CREATE TABLE IF NOT EXISTS sessions (code TEXT NOT NULL, game TEXT NOT NULL, state TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (code, game))'),
  ]);
  // 충전한 칩(bought): 예전 표에는 없던 칸이라 없으면 추가
  try { await db.prepare('ALTER TABLE players ADD COLUMN bought INTEGER NOT NULL DEFAULT 0').run(); } catch (e) { /* 이미 있음 */ }
  schemaReady = true;
}

function newCode(rng) { let s = ''; for (let i = 0; i < 8; i++) s += CODE_ABC[rng.int(CODE_ABC.length)]; return s.slice(0, 4) + '-' + s.slice(4); }
const normCode = (c) => String(c || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/^(.{4})(.{4})$/, '$1-$2');
const score = (p, cfg, held) => (held || 0) + p.chips + (p.bj ? (JSON.parse(p.bj).done ? 0 : JSON.parse(p.bj).bet) : 0) - p.entries * cfg.chips - (p.bought || 0);

async function getPlayer(db, code) {
  const p = await db.prepare('SELECT * FROM players WHERE code = ?').bind(normCode(code)).first();
  if (!p) fail('입장 코드를 찾을 수 없어요. 사되에게 받은 코드를 다시 확인해 주세요.', 404);
  return p;
}
function requirePlayable(p, now) {
  const s = seasonInfo(now);
  if (p.status !== 'ok') fail('이 코드는 사용이 정지됐어요. 사되에게 문의해 주세요.', 403);
  if (p.season !== s.id) fail(p.season < s.id ? '지난 시즌 코드예요. 이번 시즌에 참여하려면 사되에게 새 코드를 받아 주세요.' : '이 코드는 다음 시즌(월요일 0시)부터 쓸 수 있어요.', 403);
  if (!s.open) fail('지금은 시즌 정산 시간이에요. 월요일 0시에 새 시즌이 열려요.', 403);
}
function checkBet(bet, chips) {
  if (!Number.isInteger(bet) || bet < MIN_BET) fail('최소 ' + MIN_BET + '칩부터 걸 수 있어요.');
  if (bet > chips) fail('칩이 부족해요.');
}

async function leaderboard(db, cfg, season, limit) {
  const { results } = await db.prepare("SELECT code, nick, chips, entries, bought, bj FROM players WHERE season = ? AND status = 'ok'").bind(season).all();
  const held = await heldChips(db, season);
  const { results: ses } = await db.prepare("SELECT s.code, s.state FROM sessions s JOIN players p ON p.code = s.code WHERE p.season = ?").bind(season).all();
  for (const x of ses) { const st = JSON.parse(x.state); if (!st.done) held.set(x.code, (held.get(x.code) || 0) + st.bet); }
  const rows = results.map((p) => ({ code: p.code, nick: p.nick, chips: p.chips, entries: p.entries, score: score(p, cfg, held.get(p.code)) }))
    .sort((a, b) => b.score - a.score || b.chips - a.chips);
  const pool = results.reduce((a, p) => a + p.entries * cfg.fee + Math.round((p.bought || 0) * cfg.fee / cfg.chips), 0);
  return { rows: limit ? rows.slice(0, limit) : rows, pool, players: rows.length };
}
const meView = (p, cfg, rank, held) => ({ nick: p.nick, chips: p.chips, entries: p.entries, score: score(p, cfg, held), held: held || 0, rank, season: p.season, bj: games.bjView(p.bj ? JSON.parse(p.bj) : null) });

// ---- 관리자 인증: GitHub 토큰에 저장소 쓰기 권한이 있으면 통과 (10분 기억) ----
const adminOk = new Map();
async function requireAdmin(request, env) {
  const tok = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!tok) fail('관리자 토큰이 필요해요.', 401);
  const hit = adminOk.get(tok); if (hit && hit > Date.now()) return;
  const r = await fetch('https://api.github.com/repos/' + env.ADMIN_REPO, { headers: { Authorization: 'Bearer ' + tok, Accept: 'application/vnd.github+json', 'User-Agent': 'com-exchange-worker' } });
  if (!r.ok) fail('관리자 토큰이 맞지 않아요.', 401);
  const j = await r.json();
  if (!(j.permissions && (j.permissions.push || j.permissions.admin))) fail('이 토큰에는 저장소 쓰기 권한이 없어요.', 403);
  adminOk.set(tok, Date.now() + 10 * 60000);
}

async function body(request) {
  const t = await request.text(); if (t.length > 4000) fail('요청이 너무 커요.');
  try { return JSON.parse(t || '{}'); } catch (e) { fail('요청 형식이 잘못됐어요.'); }
}

export async function handleCasino(request, env, url, rng) {
  rng = rng || games.cryptoRng;
  const db = env.DB; if (!db) fail('도박장 저장소가 아직 준비되지 않았어요.', 503);
  await ensureSchema(db);
  const cfg = config(env), now = Date.now(), path = url.pathname.replace(/^\/casino/, '');

  if (path === '/info' && request.method === 'GET') {
    const s = seasonInfo(now), b = await leaderboard(db, cfg, s.id, 20);
    const out = { season: s, config: cfg, board: b.rows.map(({ code, ...r }) => r), pool: b.pool, players: b.players, me: null };
    const code = url.searchParams.get('code');
    if (code) {
      const p = await getPlayer(db, code);
      const full = p.season === s.id ? await leaderboard(db, cfg, s.id) : null;
      const rank = full ? full.rows.findIndex((r) => r.code === p.code) + 1 : null;
      out.me = meView(p, cfg, rank || null, ((full && full.rows.find((r) => r.code === p.code)) || { score: score(p, cfg) }).score - score(p, cfg));
    }
    return out;
  }

  if (path === '/play' && request.method === 'POST') {
    const q = await body(request), p = await getPlayer(db, q.code); requirePlayable(p, now);
    const game = games.SIMPLE[q.game]; if (!game) fail('없는 게임이에요.');
    const bet = q.bet; checkBet(bet, p.chips);
    const res = game(rng, String(q.choice ?? '')), payout = Math.floor(bet * res.mult);
    const r = await db.prepare("UPDATE players SET chips = chips - ?1 + ?2, updated_at = ?3 WHERE code = ?4 AND chips >= ?1 AND status = 'ok'")
      .bind(bet, payout, now, p.code).run();
    if (!r.meta || r.meta.changes !== 1) fail('칩이 부족해요.', 409);
    await db.prepare('INSERT INTO plays (code, at, game, bet, payout, detail) VALUES (?, ?, ?, ?, ?, ?)').bind(p.code, now, q.game, bet, payout, JSON.stringify(res.detail)).run();
    const me = await getPlayer(db, p.code);
    return { game: q.game, choice: q.choice, bet, payout, win: payout > bet, mult: res.mult, detail: res.detail, me: meView(me, cfg, null) };
  }

  if (path === '/bj' && request.method === 'POST') {
    const q = await body(request), p = await getPlayer(db, q.code); requirePlayable(p, now);
    const cur = p.bj ? JSON.parse(p.bj) : null;
    let st, cost = 0;
    if (q.action === 'start') {
      if (cur && !cur.done) fail('진행 중인 블랙잭부터 끝내 주세요.');
      checkBet(q.bet, p.chips); st = games.bjStart(rng, q.bet); cost = q.bet;
    } else {
      if (!cur || cur.done) fail('진행 중인 블랙잭이 없어요.');
      st = JSON.parse(p.bj);
      if (q.action === 'double') { if (p.chips < st.bet) fail('더블할 칩이 부족해요.'); cost = st.bet; }
      games.bjAction(rng, st, q.action);
    }
    const payout = st.done ? Math.floor(st.bet * st.mult) : 0;
    // 다른 요청과 겹치지 않게: 읽은 상태(bj) 그대로일 때만 저장
    const r = await db.prepare("UPDATE players SET chips = chips - ?1 + ?2, bj = ?3, updated_at = ?4 WHERE code = ?5 AND chips >= ?1 AND status = 'ok' AND (bj IS ?6)")
      .bind(cost, payout, JSON.stringify(st), now, p.code, p.bj).run();
    if (!r.meta || r.meta.changes !== 1) fail('다른 곳에서 동시에 진행됐어요. 다시 시도해 주세요.', 409);
    if (st.done) await db.prepare('INSERT INTO plays (code, at, game, bet, payout, detail) VALUES (?, ?, ?, ?, ?, ?)').bind(p.code, now, 'blackjack', st.bet, payout, JSON.stringify({ player: st.player, dealer: st.dealer, result: st.result })).run();
    const me = await getPlayer(db, p.code);
    return { bj: games.bjView(st), payout, me: meView(me, cfg, null) };
  }

  if (path === '/hilo' && request.method === 'POST') {
    const q = await body(request), p = await getPlayer(db, q.code); requirePlayable(p, now);
    const row = await db.prepare("SELECT state FROM sessions WHERE code = ? AND game = 'hilo'").bind(p.code).first();
    const prevRaw = row ? row.state : null, cur = prevRaw ? JSON.parse(prevRaw) : null;
    let st, cost = 0;
    if (q.action === 'start') {
      if (cur && !cur.done) fail('진행 중인 하이로우부터 끝내 주세요.');
      checkBet(q.bet, p.chips); st = games.hiloStart(rng, q.bet); cost = q.bet;
    } else if (q.action === 'view') {
      return { hilo: games.hiloView(cur), payout: 0, me: meView(p, cfg, null) };
    } else {
      if (!cur || cur.done) fail('진행 중인 하이로우가 없어요.');
      st = games.hiloAction(rng, cur, q.action);
    }
    const payout = st.done ? Math.floor(st.bet * st.mult) : 0;
    if (cost) {
      const r = await db.prepare("UPDATE players SET chips = chips - ?1, updated_at = ?2 WHERE code = ?3 AND chips >= ?1 AND status = 'ok'").bind(cost, now, p.code).run();
      if (!r.meta || r.meta.changes !== 1) fail('칩이 부족해요.', 409);
    }
    const w = prevRaw === null
      ? await db.prepare("INSERT OR IGNORE INTO sessions (code, game, state, updated_at) VALUES (?, 'hilo', ?, ?)").bind(p.code, JSON.stringify(st), now).run()
      : await db.prepare("UPDATE sessions SET state = ?, updated_at = ? WHERE code = ? AND game = 'hilo' AND state = ?").bind(JSON.stringify(st), now, p.code, prevRaw).run();
    if (!w.meta || w.meta.changes !== 1) { if (cost) await db.prepare('UPDATE players SET chips = chips + ? WHERE code = ?').bind(cost, p.code).run(); fail('다른 곳에서 동시에 진행됐어요. 다시 시도해 주세요.', 409); }
    if (payout) await db.prepare('UPDATE players SET chips = chips + ?, updated_at = ? WHERE code = ?').bind(payout, now, p.code).run();
    if (st.done) await db.prepare('INSERT INTO plays (code, at, game, bet, payout, detail) VALUES (?, ?, ?, ?, ?, ?)').bind(p.code, now, 'hilo', st.bet, payout, JSON.stringify({ history: st.history, result: st.result })).run();
    const me = await getPlayer(db, p.code);
    return { hilo: games.hiloView(st), payout, me: meView(me, cfg, null) };
  }

  if (path === '/rooms' || path.startsWith('/room')) {
    try {
      return await handleRooms(path, request, { db, now, url, rng, fail, body, getPlayer, requirePlayable, season: seasonInfo(now), MIN_BET });
    } catch (e) { if (e instanceof pvp.PvpError) fail(e.message); throw e; }
  }

  if (path.startsWith('/admin/')) {
    await requireAdmin(request, env);
    const s = seasonInfo(now);
    if (path === '/admin/players' && request.method === 'GET') {
      const season = url.searchParams.get('season') || s.id;
      const b = await leaderboard(db, cfg, season);
      const { results } = await db.prepare('SELECT code, nick, chips, entries, bought, status, created_at FROM players WHERE season = ? ORDER BY created_at').bind(season).all();
      const prizes = cfg.prizes.map((com, i) => ({ place: i + 1, com, winner: b.rows[i] || null }));
      return { season: s, viewing: season, config: cfg, pool: b.pool, ranking: b.rows, players: results, prizes };
    }
    if (path === '/admin/entry' && request.method === 'POST') {
      const q = await body(request);
      if (q.code) { // 재입장: 같은 시즌 코드에 칩 추가
        const p = await getPlayer(db, q.code);
        if (p.season !== s.id) fail('지난 시즌 코드에는 재입장할 수 없어요. 새 코드를 만들어 주세요.');
        if (p.entries >= cfg.maxEntries) fail('이번 시즌 입장 횟수(' + cfg.maxEntries + '번)를 다 썼어요.');
        await db.prepare('UPDATE players SET chips = chips + ?, entries = entries + 1, updated_at = ? WHERE code = ?').bind(cfg.chips, now, p.code).run();
        return { code: p.code, nick: p.nick, entries: p.entries + 1, added: cfg.chips };
      }
      const nick = String(q.nick || '').trim().slice(0, 32); if (!nick) fail('디스코드 닉네임을 넣어 주세요.');
      for (let i = 0; i < 5; i++) {
        const code = newCode(rng);
        const r = await db.prepare('INSERT OR IGNORE INTO players (code, nick, season, chips, entries, status, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)')
          .bind(code, nick, s.id, cfg.chips, 'ok', now, now).run();
        if (r.meta && r.meta.changes === 1) return { code, nick, season: s.id, chips: cfg.chips };
      }
      fail('코드를 만들지 못했어요. 다시 시도해 주세요.', 500);
    }
    if (path === '/admin/topup' && request.method === 'POST') { // COM을 받고 칩 충전 (충전한 칩은 순이익에서 빠짐)
      const q = await body(request), p = await getPlayer(db, q.code);
      if (p.season !== s.id) fail('지난 시즌 코드에는 충전할 수 없어요. 새 코드를 만들어 주세요.');
      const com = q.com;
      if (!Number.isInteger(com) || com < 1 || com > 1000000) fail('받은 COM을 숫자로 넣어 주세요.');
      const chips = Math.floor(com * cfg.chips / cfg.fee);
      await db.prepare('UPDATE players SET chips = chips + ?, bought = bought + ?, updated_at = ? WHERE code = ?').bind(chips, chips, now, p.code).run();
      await db.prepare('INSERT INTO plays (code, at, game, bet, payout, detail) VALUES (?, ?, ?, 0, ?, ?)').bind(p.code, now, 'topup', chips, JSON.stringify({ com })).run();
      return { code: p.code, nick: p.nick, com, added: chips, chips: p.chips + chips };
    }
    if (path === '/admin/status' && request.method === 'POST') {
      const q = await body(request), p = await getPlayer(db, q.code);
      if (q.status !== 'ok' && q.status !== 'blocked') fail('잘못된 상태예요.');
      await db.prepare('UPDATE players SET status = ?, updated_at = ? WHERE code = ?').bind(q.status, now, p.code).run();
      return { code: p.code, status: q.status };
    }
  }
  fail('없는 주소예요.', 404);
}

export { ApiError };
