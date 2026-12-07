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
