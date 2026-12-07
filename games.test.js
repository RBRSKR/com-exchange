const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('./lib/games.js');

// rng that returns a fixed sequence (for exact cases) or enumerates
const seq = (...xs) => { let i = 0; return { int: (n) => { const v = xs[i++ % xs.length]; assert.ok(v < n, 'value ' + v + ' >= ' + n); return v; } }; };
// exact expected return of a one-draw game: enumerate every rng value
function exactRTP(game, choice, n) { let tot = 0; for (let v = 0; v < n; v++) tot += G.SIMPLE[game](seq(v), choice).mult; return tot / n; }

test('홀짝·주사위·룰렛: 정확한 환급률', () => {
  assert.equal(exactRTP('oddeven', 'odd', 6), 0.975);
  assert.equal(exactRTP('oddeven', 'even', 6), 0.975);
  assert.equal(exactRTP('dice', 'big', 6), 0.975);
  assert.equal(exactRTP('dice', 'small', 6), 0.975);
  for (let k = 1; k <= 6; k++) assert.equal(Math.round(exactRTP('dice', String(k), 6) * 1000) / 1000, 0.95);
  const r = (c) => Math.round(exactRTP('roulette', c, 37) * 10000) / 10000;
  for (const c of ['red', 'black', 'odd', 'even', 'low', 'high', 'd1', 'd2', 'd3', 'n0', 'n17', 'n36']) assert.equal(r(c), 0.973, c);
});

test('룰렛 색과 칸', () => {
  assert.equal(G.SIMPLE.roulette(seq(0), 'red').detail.color, 'green');
  assert.equal(G.SIMPLE.roulette(seq(1), 'red').mult, 2);
  assert.equal(G.SIMPLE.roulette(seq(2), 'black').mult, 2);
  assert.equal(G.SIMPLE.roulette(seq(12), 'd1').mult, 3);
  assert.equal(G.SIMPLE.roulette(seq(13), 'd1').mult, 0);
  assert.equal(G.SIMPLE.roulette(seq(0), 'n0').mult, 36);
  assert.throws(() => G.SIMPLE.roulette(seq(1), 'n37'), G.GameError);
});

test('슬롯: 정확한 환급률 약 94%, 당첨 확률 약 22%', () => {
  const W = G.SLOT.weights, S = G.SLOT.symbols, T = W.reduce((a, b) => a + b, 0);
  let rtp = 0, hit = 0;
  for (let a = 0; a < 6; a++) for (let b = 0; b < 6; b++) for (let c = 0; c < 6; c++) {
    const p = (W[a] / T) * (W[b] / T) * (W[c] / T), m = G.slotPay([S[a], S[b], S[c]]);
    rtp += p * m; if (m) hit += p;
  }
  assert.ok(Math.abs(rtp - 0.9405) < 0.001, 'rtp ' + rtp);
  assert.ok(Math.abs(hit - 0.223) < 0.002, 'hit ' + hit);
  assert.equal(G.slotPay(['7', '7', '7']), 300);
  assert.equal(G.slotPay(['HEART', 'CLUB', 'HEART']), 2);
  assert.equal(G.slotPay(['HEART', 'HEART', 'HEART']), 5);
});

test('잘못된 선택은 거부', () => {
  assert.throws(() => G.SIMPLE.oddeven(seq(0), 'x'), G.GameError);
  assert.throws(() => G.SIMPLE.dice(seq(0), '7'), G.GameError);
});

test('블랙잭: 점수 계산', () => {
  assert.equal(G.handValue(['AS', 'KH']), 21);
  assert.equal(G.handValue(['AS', 'AH', '9D']), 21);
  assert.equal(G.handValue(['AS', 'AH', 'AD', 'AC']), 14);
  assert.equal(G.handValue(['KS', 'QH', '5D']), 25);
});

// rng for blackjack: rank index then suit index per card
const cards = (...ranks) => { const map = { A: 0, '2': 1, '3': 2, '4': 3, '5': 4, '6': 5, '7': 6, '8': 7, '9': 8, '10': 9, J: 10, Q: 11, K: 12 }; const xs = []; ranks.forEach((r) => xs.push(map[r], 0)); return seq(...xs); };

test('블랙잭: 내추럴 2.5배, 딜러 블랙잭, 무승부', () => {
  // order: player1, player2, dealer1, dealer2
  let s = G.bjStart(cards('A', 'K', '9', '7'), 100); assert.equal(s.result, 'blackjack'); assert.equal(s.mult, 2.5); assert.ok(s.done);
  s = G.bjStart(cards('9', '7', 'A', 'K'), 100); assert.equal(s.result, 'lose');
  s = G.bjStart(cards('A', 'K', 'A', 'Q'), 100); assert.equal(s.result, 'push'); assert.equal(s.mult, 1);
});

test('블랙잭: 히트·스탠드·버스트·더블', () => {
  let s = G.bjStart(cards('10', '6', '10', '7', 'K'), 100);
  assert.ok(!s.done); assert.deepEqual(G.bjView(s).dealer[1], '??');
  G.bjAction(cards('K'), s, 'hit'); assert.equal(s.result, 'bust'); assert.equal(s.mult, 0);
  s = G.bjStart(cards('10', '9', '10', '6'), 100);
  G.bjAction(cards('5'), s, 'stand'); // dealer 16 draws 5 → 21
  assert.equal(s.result, 'lose');
  s = G.bjStart(cards('6', '5', '10', '7'), 100);
  G.bjAction(cards('K'), s, 'double'); // 21 vs 17
  assert.equal(s.bet, 200); assert.equal(s.result, 'win'); assert.equal(s.mult, 2);
  assert.throws(() => G.bjAction(cards('2'), s, 'hit'), G.GameError);
  s = G.bjStart(cards('10', '7', '10', '8'), 100); G.bjAction(cards('2'), s, 'stand'); assert.equal(s.result, 'lose');
  s = G.bjStart(cards('10', '8', '10', '8'), 100); G.bjAction(cards('2'), s, 'stand'); assert.equal(s.result, 'push');
});

test('블랙잭: 무작위로 많이 해 봐도 환급률이 상식적인 범위', () => {
  let bet = 0, back = 0;
  for (let i = 0; i < 200000; i++) {
    const s = G.bjStart(G.cryptoRng, 10);
    while (!s.done) G.bjAction(G.cryptoRng, s, G.handValue(s.player) < 17 ? 'hit' : 'stand'); // 딜러 따라하기
    bet += s.bet; back += s.bet * s.mult;
  }
  const rtp = back / bet;
  assert.ok(rtp > 0.9 && rtp < 1.0, 'blackjack rtp ' + rtp.toFixed(3));
});

test('난수가 치우치지 않는다', () => {
  const n = 7, cnt = new Array(n).fill(0), N = 140000;
  for (let i = 0; i < N; i++) cnt[G.cryptoRng.int(n)]++;
  cnt.forEach((c) => assert.ok(Math.abs(c - N / n) < N / n * 0.03, String(cnt)));
});

test('돌림판: 칸 구성과 환급률', () => {
  const games = require('./lib/games.js'); const W = games.WHEEL; assert.equal(W.length, 24);
  const cnt = (m) => W.filter((x) => x === m).length;
  assert.deepEqual([cnt(0), cnt(1), cnt(2), cnt(3), cnt(7)], [14, 4, 3, 2, 1]);
  assert.ok(Math.abs(W.reduce((a, b) => a + b, 0) / 24 - 0.9583) < 0.001);
  for (let i = 0; i < 24; i++) { const r = games.SIMPLE.wheel({ int: () => i }); assert.equal(r.mult, W[i]); assert.equal(r.detail.index, i); }
});

test('사다리: 고른 줄에서 출발해 길을 따라감, 환급률 95%', () => {
  const g = require('./lib/games.js');
  assert.throws(() => g.SIMPLE.ladder(G.cryptoRng, '4')); assert.throws(() => g.SIMPLE.ladder(G.cryptoRng, ''));
  let tot = 0; const N = 40000, hits = [0, 0, 0, 0];
  for (let i = 0; i < N; i++) {
    const r = g.SIMPLE.ladder(G.cryptoRng, String(i % 4)); tot += r.mult; hits[r.detail.end]++;
    // 길 다시 따라가 보기
    let x = r.detail.start; for (let row = 0; row < 10; row++) { if (r.detail.rungs.some(([a, b]) => a === row && b === x)) x++; else if (r.detail.rungs.some(([a, b]) => a === row && b === x - 1)) x--; }
    assert.equal(x, r.detail.end); assert.equal(r.mult, r.detail.bottom[x]);
    for (const [row, gap] of r.detail.rungs) assert.ok(!r.detail.rungs.some(([a, b]) => a === row && b === gap + 1), 'no touching rungs');
  }
  assert.ok(Math.abs(tot / N - 0.95) < 0.02, 'rtp ' + tot / N);
});
test('윷: 확률대로 정확한 환급률', () => {
  const g = require('./lib/games.js');
  for (const [k, v] of Object.entries(g.YUT)) {
    let ev = 0; for (let m = 0; m < 16; m++) { let i = 0; const r = g.SIMPLE.yut({ int: () => (m >> (i++)) & 1 }, k); ev += r.mult / 16; }
    assert.ok(ev > 0.93 && ev <= 0.96, k + ' ' + ev);
  }
  assert.throws(() => g.SIMPLE.yut(G.cryptoRng, 'x'));
});
test('하이로우: 맞히면 배수 증가, 틀리거나 같으면 끝, 받기', () => {
  const g = require('./lib/games.js'), q = (...xs) => ({ int: () => xs.shift() });
  let s = g.hiloStart(q(4, 0), 100); assert.equal(s.card, '5S');
  g.hiloAction(q(9, 0), s, 'high'); assert.equal(s.card, '10S'); assert.equal(s.mult, Math.floor(0.95 / (8 / 13) * 100) / 100); assert.ok(!s.done);
  assert.throws(() => g.hiloStart(q(12, 0), 1) && g.hiloAction(q(), g.hiloStart(q(12, 0), 1), 'high'), /K보다/);
  g.hiloAction(q(9, 1), s, 'low'); assert.ok(s.done); assert.equal(s.result, 'lose'); assert.equal(s.mult, 0); // 같은 숫자 → 짐
  s = g.hiloStart(q(6, 0), 100); assert.throws(() => g.hiloAction(q(), s, 'cash'));
  g.hiloAction(q(0, 0), s, 'low'); g.hiloAction(q(), s, 'cash'); assert.equal(s.result, 'cash'); assert.ok(s.mult > 1);
  // 무작위로 한 번만 맞히고 받는 전략의 환급률 ≈ 0.95
  let tot = 0; const N = 60000;
  for (let i = 0; i < N; i++) { const t = g.hiloStart(G.cryptoRng, 1), o = g.hiloOdds(t.card); g.hiloAction(G.cryptoRng, t, o.high >= o.low ? 'high' : 'low'); if (!t.done) g.hiloAction(G.cryptoRng, t, 'cash'); tot += t.mult; }
  assert.ok(Math.abs(tot / N - 0.95) < 0.02, 'rtp ' + tot / N);
});
