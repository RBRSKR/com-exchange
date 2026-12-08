// Worker casino API, run against node:sqlite as a stand-in for Cloudflare D1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

function d1() {
  const db = new DatabaseSync(':memory:');
  const wrap = (sql) => {
    let args = [];
    const st = { bind: (...a) => { args = a; return st; },
      first: async () => db.prepare(sql).get(...args) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...args) }),
      run: async () => { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; } };
    return st;
  };
  return { prepare: wrap, batch: async (sts) => { for (const s of sts) await s.run(); }, raw: db };
}

let NOW = Date.parse('2026-12-09T15:00:00+09:00'); // Wednesday
const realNow = Date.now; Date.now = () => NOW;
globalThis.fetch = async (u, o) => {
  if (String(u).startsWith('https://api.github.com/repos/')) {
    const tok = o.headers.Authorization;
    if (tok === 'Bearer good') return new Response(JSON.stringify({ permissions: { push: true } }));
    if (tok === 'Bearer readonly') return new Response(JSON.stringify({ permissions: { push: false } }));
    return new Response('{}', { status: 401 });
  }
  throw new Error('unexpected fetch ' + u);
};
const worker = (await import('./worker/index.js')).default;
const { seasonInfo } = await import('./worker/casino.js');
const env = { DB: d1(), ADMIN_REPO: 'RBRSKR/com-exchange', ENTRY_FEE: '1000', ENTRY_CHIPS: '10000', MAX_ENTRIES: '3', PRIZES: '100000' };
const ctx = { waitUntil() {} };
async function call(method, path, bodyObj, token) {
  const h = { 'Content-Type': 'application/json' }; if (token) h.Authorization = 'Bearer ' + token;
  const r = await worker.fetch(new Request('https://w' + path, { method, headers: h, body: bodyObj ? JSON.stringify(bodyObj) : undefined }), env, ctx);
  return { status: r.status, j: await r.json(), cors: r.headers.get('access-control-allow-origin') };
}

test('시즌 경계: 월 0시 ~ 일 22시, 일 22시 이후 만든 코드는 다음 시즌', () => {
  const s = seasonInfo(Date.parse('2026-12-09T15:00:00+09:00'));
  assert.equal(s.id, '2026-12-07'); assert.ok(s.open);
  assert.equal(new Date(s.end).toISOString(), '2026-12-13T13:00:00.000Z'); // 일 22:00 KST
  const late = seasonInfo(Date.parse('2026-12-13T22:30:00+09:00'));
  assert.equal(late.id, '2026-12-14'); assert.equal(late.open, false); assert.ok(late.settling);
  assert.equal(seasonInfo(Date.parse('2026-12-14T00:00:00+09:00')).id, '2026-12-14');
  assert.ok(seasonInfo(Date.parse('2026-12-14T00:00:00+09:00')).open);
  assert.equal(seasonInfo(Date.parse('2026-12-13T21:59:59+09:00')).id, '2026-12-07');
});

let A, B;
test('관리자 인증과 입장 코드 발급', async () => {
  assert.equal((await call('POST', '/casino/admin/entry', { nick: 'x' })).status, 401);
  assert.equal((await call('POST', '/casino/admin/entry', { nick: 'x' }, 'bad')).status, 401);
  assert.equal((await call('POST', '/casino/admin/entry', { nick: 'x' }, 'readonly')).status, 403);
  const r = await call('POST', '/casino/admin/entry', { nick: '철수' }, 'good');
  assert.equal(r.status, 200); assert.match(r.j.code, /^[2-9A-Z]{4}-[2-9A-Z]{4}$/); assert.equal(r.j.chips, 10000); assert.equal(r.cors, '*');
  A = r.j.code; B = (await call('POST', '/casino/admin/entry', { nick: '영희' }, 'good')).j.code;
  assert.equal((await call('POST', '/casino/admin/entry', { nick: '' }, 'good')).status, 400);
});

test('손님 정보와 코드 입력(대소문자·하이픈 무관)', async () => {
  const r = await call('GET', '/casino/info?code=' + A.toLowerCase().replace('-', ''));
  assert.equal(r.status, 200); assert.equal(r.j.me.nick, '철수'); assert.equal(r.j.me.chips, 10000); assert.equal(r.j.pool, 2000);
  assert.ok(!JSON.stringify(r.j.board).includes(A), 'board must not leak codes');
  assert.equal((await call('GET', '/casino/info?code=ZZZZ-ZZZZ')).status, 404);
});

test('간단한 게임 4종: 칩이 정확히 오간다', async () => {
  let chips = 10000;
  for (const [game, choice] of [['oddeven', 'odd'], ['dice', 'big'], ['dice', '3'], ['roulette', 'red'], ['roulette', 'n17'], ['slots', '']]) {
    for (let i = 0; i < 20; i++) {
      const r = await call('POST', '/casino/play', { code: A, game, bet: 50, choice });
      assert.equal(r.status, 200, JSON.stringify(r.j));
      chips = chips - 50 + r.j.payout; assert.equal(r.j.me.chips, chips);
      assert.equal(r.j.payout, Math.floor(50 * r.j.mult));
    }
  }
  const rows = env.DB.raw.prepare('SELECT COUNT(*) n, SUM(payout - bet) d FROM plays WHERE code = ?').get(A);
  assert.equal(rows.n, 120); assert.equal(10000 + rows.d, chips);
});

test('베팅 검사: 최소, 칩 부족, 없는 게임', async () => {
  assert.equal((await call('POST', '/casino/play', { code: A, game: 'dice', bet: 5, choice: 'big' })).status, 400);
  assert.equal((await call('POST', '/casino/play', { code: A, game: 'dice', bet: 99999999, choice: 'big' })).status, 400);
  assert.equal((await call('POST', '/casino/play', { code: A, game: 'poker', bet: 10 })).status, 400);
  assert.equal((await call('POST', '/casino/play', { code: A, game: 'dice', bet: 10, choice: 'x' })).status, 400);
  assert.equal((await call('POST', '/casino/play', { code: A, game: 'dice', bet: '10', choice: 'big' })).status, 400);
});

test('블랙잭: 시작 → 진행 → 정산, 칩 계산', async () => {
  for (let round = 0; round < 30; round++) {
    const before = (await call('GET', '/casino/info?code=' + B)).j.me.chips;
    let r = await call('POST', '/casino/bj', { code: B, action: 'start', bet: 100 });
    assert.equal(r.status, 200, JSON.stringify(r.j));
    assert.equal(r.j.me.chips, before - 100 + r.j.payout);
    if (!r.j.bj.done) {
      assert.equal(r.j.bj.dealer[1], '??');
      assert.equal((await call('POST', '/casino/bj', { code: B, action: 'start', bet: 100 })).status, 400, 'no second hand while one is open');
      const act = round % 3 === 0 ? 'double' : 'stand';
      r = await call('POST', '/casino/bj', { code: B, action: act });
      assert.equal(r.status, 200, JSON.stringify(r.j));
      assert.ok(r.j.bj.done);
      const stake = act === 'double' ? 200 : 100;
      assert.equal(r.j.me.chips, before - stake + r.j.payout);
    }
  }
  assert.equal((await call('POST', '/casino/bj', { code: B, action: 'hit' })).status, 400);
});

test('재입장(최대 3번)과 랭킹은 순이익 기준', async () => {
  let r = await call('POST', '/casino/admin/entry', { code: A }, 'good'); assert.equal(r.status, 200); assert.equal(r.j.entries, 2);
  r = await call('POST', '/casino/admin/entry', { code: A }, 'good'); assert.equal(r.j.entries, 3);
  r = await call('POST', '/casino/admin/entry', { code: A }, 'good'); assert.equal(r.status, 400);
  const info = (await call('GET', '/casino/info?code=' + A)).j;
  assert.equal(info.me.entries, 3); assert.equal(info.me.score, info.me.chips - 30000); assert.equal(info.pool, 4000);
  const adm = (await call('GET', '/casino/admin/players', null, 'good')).j;
  assert.equal(adm.players.length, 2); assert.equal(adm.prizes.length, 1); assert.equal(adm.prizes[0].com, 100000); assert.equal(adm.prizes[0].winner.score, adm.ranking[0].score);
  assert.ok(adm.ranking[0].score >= adm.ranking[1].score);
});

test('정지된 코드, 정산 시간, 지난 시즌 코드는 게임 불가', async () => {
  await call('POST', '/casino/admin/status', { code: B, status: 'blocked' }, 'good');
  assert.equal((await call('POST', '/casino/play', { code: B, game: 'dice', bet: 10, choice: 'big' })).status, 403);
  await call('POST', '/casino/admin/status', { code: B, status: 'ok' }, 'good');
  NOW = Date.parse('2026-12-13T22:10:00+09:00');
  let r = await call('POST', '/casino/play', { code: A, game: 'dice', bet: 10, choice: 'big' });
  assert.equal(r.status, 403); assert.match(r.j.error, /정산|지난 시즌/);
  const next = (await call('POST', '/casino/admin/entry', { nick: '민수' }, 'good')).j; assert.equal(next.season, '2026-12-14');
  assert.equal((await call('POST', '/casino/play', { code: next.code, game: 'dice', bet: 10, choice: 'big' })).status, 403);
  NOW = Date.parse('2026-12-14T09:00:00+09:00');
  assert.equal((await call('POST', '/casino/play', { code: next.code, game: 'dice', bet: 10, choice: 'big' })).status, 200);
  r = await call('POST', '/casino/play', { code: A, game: 'dice', bet: 10, choice: 'big' });
  assert.equal(r.status, 403); assert.match(r.j.error, /지난 시즌/);
  const old = (await call('GET', '/casino/admin/players?season=2026-12-07', null, 'good')).j; assert.equal(old.players.length, 2);
});

test('주식 API는 그대로 GET만', async () => {
  const r = await worker.fetch(new Request('https://w/api/data', { method: 'POST' }), env, ctx);
  assert.equal(r.status, 405);
});

// ---------------- 같이 하는 게임 ----------------
const pvp = (await import('./lib/pvp.js')).default;
test('오목 규칙: 다섯 개, 여섯 개, 대각선, 차례, 겹침', () => {
  let st = pvp.newState('gomoku');
  const play = (who, x, y) => { const r = pvp.gomokuMove(st, who, x, y); st = r.state; return r; };
  for (let i = 0; i < 4; i++) { assert.equal(play('host', i, 7).done, false); play('guest', i, 8); }
  assert.throws(() => pvp.gomokuMove(st, 'guest', 9, 9), /차례/);
  assert.throws(() => pvp.gomokuMove(st, 'host', 0, 7), /이미/);
  const r = play('host', 4, 7); assert.equal(r.done, true); assert.equal(r.winner, 'host'); assert.equal(r.state.line.length, 5);
  st = pvp.newState('gomoku');
  for (let i = 0; i < 5; i++) { play('host', i, i); if (i < 4) play('guest', 14, i); }
  assert.equal(st.line.length, 5);
  st = pvp.newState('gomoku'); // 장목(6개)도 승리
  for (const x of [0, 1, 2, 4, 5]) { play('host', x, 0); play('guest', x, 3); }
  assert.equal(play('host', 3, 0).winner, 'host'); assert.equal(st.line.length, 6);
});
test('가위바위보 규칙과 숨김', () => {
  let st = pvp.newState('rps'); let r = pvp.rpsMove(st, 'host', 'rock'); st = r.state;
  const v = pvp.viewState('rps', st, 'guest'); assert.equal(v.mine, null); assert.equal(v.otherReady, true); assert.ok(!JSON.stringify(v).includes('rock'));
  r = pvp.rpsMove(st, 'guest', 'rock'); assert.equal(r.done, false); assert.ok(r.tie); st = r.state;
  st = pvp.rpsMove(st, 'host', 'paper').state; r = pvp.rpsMove(st, 'guest', 'rock'); assert.equal(r.winner, 'host');
  st = pvp.rpsMove(pvp.newState('rps'), 'host', 'scissors').state; assert.equal(pvp.rpsMove(st, 'guest', 'rock').winner, 'guest');
  assert.equal(pvp.winPrize(500), 950);
});

test('방: 판돈 맡기기 → 오목 승리 → 95% 지급, 랭킹엔 맡긴 칩 포함', async () => {
  NOW = Date.parse('2026-12-15T12:00:00+09:00');
  const H = (await call('POST', '/casino/admin/entry', { nick: '호스트' }, 'good')).j.code;
  const G = (await call('POST', '/casino/admin/entry', { nick: '게스트' }, 'good')).j.code;
  let r = await call('POST', '/casino/room/create', { code: H, game: 'gomoku', stake: 1000 }); assert.equal(r.status, 200, JSON.stringify(r.j));
  const id = r.j.id; assert.equal(r.j.status, 'open'); assert.equal(r.j.prize, 1900);
  assert.equal((await call('POST', '/casino/room/create', { code: H, game: 'rps', stake: 10 })).status, 400, 'one room at a time');
  let info = (await call('GET', '/casino/info?code=' + H)).j.me; assert.equal(info.chips, 9000); assert.equal(info.score, 0);
  const lobby = (await call('GET', '/casino/rooms?code=' + G)).j; assert.equal(lobby.rooms.length, 1); assert.equal(lobby.rooms[0].host, '호스트'); assert.ok(!JSON.stringify(lobby).includes(H));
  assert.equal((await call('POST', '/casino/room/join', { code: H, id })).status, 400);
  r = await call('POST', '/casino/room/join', { code: G, id }); assert.equal(r.j.status, 'playing'); assert.equal(r.j.me, 'guest');
  assert.equal((await call('POST', '/casino/room/move', { code: G, id, x: 0, y: 0 })).status, 400, 'host first');
  for (let i = 0; i < 4; i++) { await call('POST', '/casino/room/move', { code: H, id, x: 7 + i, y: 7 }); await call('POST', '/casino/room/move', { code: G, id, x: 7 + i, y: 8 }); }
  r = await call('POST', '/casino/room/move', { code: H, id, x: 11, y: 7 });
  assert.equal(r.j.status, 'done'); assert.deepEqual(r.j.result, { winner: 'host', reason: 'win' });
  assert.equal((await call('GET', '/casino/info?code=' + H)).j.me.chips, 9000 + 1900);
  assert.equal((await call('GET', '/casino/info?code=' + G)).j.me.chips, 9000);
  assert.equal((await call('POST', '/casino/room/move', { code: G, id, x: 0, y: 0 })).status, 400, 'finished');
  const plays = env.DB.raw.prepare("SELECT code, payout FROM plays WHERE game = 'pvp-gomoku' ORDER BY code").all(); assert.equal(plays.length, 2);
});

test('방: 가위바위보 비김 → 다시, 시간 초과, 기권, 방 닫기 환불', async () => {
  const H = (await call('POST', '/casino/admin/entry', { nick: 'A' }, 'good')).j.code;
  const G = (await call('POST', '/casino/admin/entry', { nick: 'B' }, 'good')).j.code;
  let id = (await call('POST', '/casino/room/create', { code: H, game: 'rps', stake: 200 })).j.id;
  await call('POST', '/casino/room/join', { code: G, id });
  await call('POST', '/casino/room/move', { code: H, id, choice: 'rock' });
  let v = (await call('GET', `/casino/room?code=${G}&id=${id}`)).j; assert.equal(v.state.otherReady, true); assert.ok(!JSON.stringify(v).includes('rock'));
  let r = await call('POST', '/casino/room/move', { code: G, id, choice: 'rock' }); assert.equal(r.j.status, 'playing'); assert.equal(r.j.state.rounds.length, 1);
  await call('POST', '/casino/room/move', { code: G, id, choice: 'paper' });
  NOW += 61000; // A가 시간 안에 안 냄 → B 승
  v = (await call('GET', `/casino/room?code=${H}&id=${id}`)).j; assert.equal(v.status, 'done'); assert.deepEqual(v.result, { winner: 'guest', reason: 'timeout' });
  assert.equal((await call('GET', '/casino/info?code=' + G)).j.me.chips, 10000 - 200 + 380);
  // 기권
  id = (await call('POST', '/casino/room/create', { code: H, game: 'gomoku', stake: 100 })).j.id;
  await call('POST', '/casino/room/join', { code: G, id });
  r = await call('POST', '/casino/room/resign', { code: H, id }); assert.deepEqual(r.j.result, { winner: 'guest', reason: 'resign' });
  // 방 닫기 → 환불, 30분 지나면 자동 환불
  const before = (await call('GET', '/casino/info?code=' + H)).j.me.chips;
  id = (await call('POST', '/casino/room/create', { code: H, game: 'rps', stake: 300 })).j.id;
  assert.equal((await call('POST', '/casino/room/cancel', { code: G, id })).status, 403);
  await call('POST', '/casino/room/cancel', { code: H, id });
  assert.equal((await call('GET', '/casino/info?code=' + H)).j.me.chips, before);
  id = (await call('POST', '/casino/room/create', { code: H, game: 'rps', stake: 300 })).j.id;
  NOW += 31 * 60000;
  const lobby = (await call('GET', '/casino/rooms')).j; assert.equal(lobby.rooms.length, 0);
  assert.equal((await call('GET', '/casino/info?code=' + H)).j.me.chips, before);
  // 칩 총합 보존: 모든 칩 + 수수료 = 입장 칩
});

test('새 게임 서버: 사다리·윷 플레이, 하이로우 칩 계산', async () => {
  const K = (await call('POST', '/casino/admin/entry', { nick: '보드게임' }, 'good')).j.code;
  let chips = 10000;
  for (const [game, choice] of [['ladder', '2'], ['yut', 'gae'], ['yut', 'mo'], ['wheel', '']]) for (let i = 0; i < 10; i++) {
    const r = await call('POST', '/casino/play', { code: K, game, bet: 100, choice }); assert.equal(r.status, 200, JSON.stringify(r.j));
    chips += r.j.payout - 100; assert.equal(r.j.me.chips, chips);
  }
  assert.equal((await call('POST', '/casino/play', { code: K, game: 'ladder', bet: 100, choice: '9' })).status, 400);
  for (let round = 0; round < 25; round++) {
    let r = await call('POST', '/casino/hilo', { code: K, action: 'start', bet: 200 }); assert.equal(r.status, 200, JSON.stringify(r.j));
    chips -= 200; assert.equal(r.j.me.chips, chips);
    assert.equal((await call('POST', '/casino/hilo', { code: K, action: 'start', bet: 200 })).status, 400);
    const sc = (await call('GET', '/casino/info?code=' + K)).j.me.score; assert.equal(sc, chips + 200 - 10000, 'bet in play counts');
    let h = r.j.hilo;
    while (!h.done) {
      const act = h.history.length >= 2 ? 'cash' : (h.next.pHigh >= h.next.pLow ? 'high' : 'low');
      r = await call('POST', '/casino/hilo', { code: K, action: act }); assert.equal(r.status, 200, JSON.stringify(r.j)); h = r.j.hilo;
    }
    chips += r.j.payout; assert.equal(r.j.me.chips, chips); assert.equal(r.j.payout, Math.floor(200 * h.mult));
  }
  assert.equal((await call('POST', '/casino/hilo', { code: K, action: 'high' })).status, 400);
});

test('관리자 칩 충전: COM × 10칩, 순이익에는 안 들어감, 입장 횟수와 별개', async () => {
  const K = (await call('POST', '/casino/admin/entry', { nick: '충전손님' }, 'good')).j.code;
  await call('POST', '/casino/play', { code: K, game: 'dice', bet: 1000, choice: 'big' });
  const before = (await call('GET', '/casino/info?code=' + K)).j.me;
  assert.equal((await call('POST', '/casino/admin/topup', { code: K, com: 500 })).status, 401);
  assert.equal((await call('POST', '/casino/admin/topup', { code: K, com: 0 }, 'good')).status, 400);
  assert.equal((await call('POST', '/casino/admin/topup', { code: K, com: '500' }, 'good')).status, 400);
  const r = await call('POST', '/casino/admin/topup', { code: K, com: 500 }, 'good');
  assert.equal(r.status, 200); assert.equal(r.j.added, 5000);
  const after = (await call('GET', '/casino/info?code=' + K)).j.me;
  assert.equal(after.chips, before.chips + 5000); assert.equal(after.score, before.score); assert.equal(after.entries, 1);
  const adm = (await call('GET', '/casino/admin/players', null, 'good')).j;
  assert.equal(adm.players.find((p) => p.code === K).bought, 5000);
});
