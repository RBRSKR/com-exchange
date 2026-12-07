// COM 카지노 게임 규칙. 결과는 서버(Cloudflare Worker)에서만 정한다.
// 모든 함수는 rng.int(n) → 0..n-1 (치우침 없는 난수)을 받는다. 테스트에서는 가짜 rng를 넣는다.
'use strict';

class GameError extends Error {}
const bad = (m) => { throw new GameError(m); };

// 실제 서비스용 난수: crypto.getRandomValues + 거절 샘플링(치우침 없음)
const cryptoRng = {
  int(n) {
    if (!(n > 0 && n <= 0x100000000)) bad('잘못된 난수 범위');
    const lim = Math.floor(0x100000000 / n) * n, a = new Uint32Array(1);
    for (;;) { crypto.getRandomValues(a); if (a[0] < lim) return a[0] % n; }
  },
};

// 배당은 "건 칩 포함 돌려받는 배수" (2 = 건 만큼 따고 원금도 돌려받음)
const PAY = {
  oddeven: 1.95,          // 홀/짝 50%
  dicebs: 1.95,           // 대(4~6)/소(1~3) 50%
  dicenum: 5.7,           // 숫자 맞히기 1/6
  roulette: { color: 2, parity: 2, half: 2, dozen: 3, number: 36 },
};

const SLOT = {
  symbols: ['7', 'BAR', 'STAR', 'DIA', 'CLUB', 'HEART'],
  weights: [2, 4, 6, 8, 10, 12],
  three: { '7': 300, BAR: 100, STAR: 40, DIA: 15, CLUB: 10, HEART: 5 },
  twoHearts: 2,           // 하트 정확히 2개
};
const SLOT_TOTAL = SLOT.weights.reduce((a, b) => a + b, 0);

const RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);

// ---- 한 판에 끝나는 게임 ----
function oddeven(rng, choice) {
  if (choice !== 'odd' && choice !== 'even') bad('홀 또는 짝을 고르세요.');
  const die = rng.int(6) + 1, win = (die % 2 === 1) === (choice === 'odd');
  return { win, mult: win ? PAY.oddeven : 0, detail: { die } };
}

function dice(rng, choice) {
  const die = rng.int(6) + 1;
  if (choice === 'big' || choice === 'small') {
    const win = choice === 'big' ? die >= 4 : die <= 3;
    return { win, mult: win ? PAY.dicebs : 0, detail: { die } };
  }
  const n = Number(choice);
  if (!Number.isInteger(n) || n < 1 || n > 6) bad('대, 소 또는 1~6 중에서 고르세요.');
  const win = die === n;
  return { win, mult: win ? PAY.dicenum : 0, detail: { die } };
}

function rouletteWins(n, choice) {
  if (n === 0) return choice === 'n0' ? PAY.roulette.number : 0;
  switch (choice) {
    case 'red': return RED.has(n) ? PAY.roulette.color : 0;
    case 'black': return !RED.has(n) ? PAY.roulette.color : 0;
    case 'odd': return n % 2 === 1 ? PAY.roulette.parity : 0;
    case 'even': return n % 2 === 0 ? PAY.roulette.parity : 0;
    case 'low': return n <= 18 ? PAY.roulette.half : 0;
    case 'high': return n >= 19 ? PAY.roulette.half : 0;
    case 'd1': return n <= 12 ? PAY.roulette.dozen : 0;
    case 'd2': return n >= 13 && n <= 24 ? PAY.roulette.dozen : 0;
    case 'd3': return n >= 25 ? PAY.roulette.dozen : 0;
    default: return choice === 'n' + n ? PAY.roulette.number : 0;
  }
}
const ROULETTE_CHOICES = new Set(['red', 'black', 'odd', 'even', 'low', 'high', 'd1', 'd2', 'd3', ...Array.from({ length: 37 }, (_, i) => 'n' + i)]);
function roulette(rng, choice) {
  if (!ROULETTE_CHOICES.has(choice)) bad('룰렛 베팅을 고르세요.');
  const n = rng.int(37), mult = rouletteWins(n, choice);
  return { win: mult > 0, mult, detail: { number: n, color: n === 0 ? 'green' : RED.has(n) ? 'red' : 'black' } };
}

function slotSymbol(rng) {
  let r = rng.int(SLOT_TOTAL);
  for (let i = 0; i < SLOT.symbols.length; i++) { if (r < SLOT.weights[i]) return SLOT.symbols[i]; r -= SLOT.weights[i]; }
  return SLOT.symbols[SLOT.symbols.length - 1];
}
function slotPay(reels) {
  if (reels[0] === reels[1] && reels[1] === reels[2]) return SLOT.three[reels[0]];
  if (reels.filter((s) => s === 'HEART').length === 2) return SLOT.twoHearts;
  return 0;
}
function slots(rng) {
  const reels = [slotSymbol(rng), slotSymbol(rng), slotSymbol(rng)], mult = slotPay(reels);
  return { win: mult > 0, mult, detail: { reels } };
}

// 돌림판: 24칸, 칸마다 배수. 꽝14 ×1 4칸 ×2 3칸 ×3 2칸 ×7 1칸 → 환급률 23/24 = 95.8%
const WHEEL = [7, 0, 2, 0, 1, 0, 0, 3, 0, 1, 0, 2, 0, 0, 1, 0, 3, 0, 0, 2, 0, 1, 0, 0];
function wheel(rng) { const index = rng.int(WHEEL.length), mult = WHEEL[index]; return { win: mult > 0, mult, detail: { index, mult } }; }
// 사다리타기: 4줄. 아래 칸 [꽝, 꽝, ×1.5, ×2.3]이 무작위로 섞이고 사다리도 무작위 → 어느 줄을 골라도 환급률 95%
const LADDER = { lines: 4, rows: 10, prizes: [0, 0, 1.5, 2.3] };
function ladder(rng, choice) {
  const start = Number(choice);
  if (!(Number.isInteger(start) && start >= 0 && start < LADDER.lines) || String(choice).trim() === '') bad('줄을 골라 주세요.');
  const rungs = [];
  for (let r = 0; r < LADDER.rows; r++) { // 한 줄(행)마다 가로선: 이웃한 가로선은 겹치지 않게
    let prev = false;
    for (let g = 0; g < LADDER.lines - 1; g++) { const on = !prev && rng.int(5) < 2; if (on) rungs.push([r, g]); prev = on; }
  }
  const bottom = LADDER.prizes.slice();
  for (let i = bottom.length - 1; i > 0; i--) { const j = rng.int(i + 1); [bottom[i], bottom[j]] = [bottom[j], bottom[i]]; }
  let x = start;
  for (let r = 0; r < LADDER.rows; r++) {
    if (rungs.some(([rr, g]) => rr === r && g === x)) x++;
    else if (rungs.some(([rr, g]) => rr === r && g === x - 1)) x--;
  }
  const mult = bottom[x];
  return { win: mult > 1, mult, detail: { start, end: x, rungs, bottom } };
}

// 윷놀이 베팅: 윷가락 4개(각각 반반). 배(평평한 면) 개수 1 도, 2 개, 3 걸, 4 윷, 0 모
const YUT = { do: { n: 1, pay: 3.8 }, gae: { n: 2, pay: 2.5 }, geol: { n: 3, pay: 3.8 }, yut: { n: 4, pay: 15 }, mo: { n: 0, pay: 15 } };
function yut(rng, choice) {
  const pick = YUT[choice]; if (!pick) bad('도, 개, 걸, 윷, 모 중에서 골라 주세요.');
  const sticks = [0, 1, 2, 3].map(() => rng.int(2) === 1); // true = 배(평평한 면)가 위
  const flat = sticks.filter(Boolean).length, name = Object.keys(YUT).find((k) => YUT[k].n === flat);
  const mult = name === choice ? pick.pay : 0;
  return { win: mult > 0, mult, detail: { sticks, result: name } };
}
const SIMPLE = { oddeven, dice, roulette, slots, wheel, ladder, yut };

// ---- 하이로우: 다음 카드가 높을지 낮을지 계속 맞히기. 같으면 짐. 언제든 그만두고 받기 ----
// 한 번 맞힐 때마다 배수 × (0.95 ÷ 맞힐 확률). A=1 … K=13. 배수는 100배에서 자동으로 받음.
const HILO_MAX = 100;
const rankNum = (c) => RANKS.indexOf(c.slice(0, -1)) + 1;
function hiloOdds(card) { const n = rankNum(card); return { high: (13 - n) / 13, low: (n - 1) / 13 }; }
const stepMult = (p) => Math.floor(0.95 / p * 100) / 100;
function hiloStart(rng, bet) { return { bet, card: drawCard(rng), history: [], mult: 1, done: false, result: null }; }
function hiloAction(rng, s, action) {
  if (s.done) bad('이미 끝난 판이에요.');
  if (action === 'cash') {
    if (!s.history.length) bad('한 번은 맞혀야 받을 수 있어요.');
    s.done = true; s.result = 'cash'; return s;
  }
  if (action !== 'high' && action !== 'low') bad('높다(하이) 또는 낮다(로우)를 골라 주세요.');
  const p = hiloOdds(s.card)[action]; if (!p) bad(action === 'high' ? 'K보다 높은 카드는 없어요.' : 'A보다 낮은 카드는 없어요.');
  const next = drawCard(rng), a = rankNum(s.card), b = rankNum(next);
  const ok = action === 'high' ? b > a : b < a;
  s.history.push([s.card, action, next, ok]); s.card = next;
  if (!ok) { s.done = true; s.result = 'lose'; s.mult = 0; return s; }
  s.mult = Math.min(HILO_MAX, Math.floor(s.mult * stepMult(p) * 100) / 100);
  if (s.mult >= HILO_MAX) { s.done = true; s.result = 'cash'; }
  return s;
}
function hiloView(s) {
  if (!s) return null;
  const o = hiloOdds(s.card);
  return { ...s, next: s.done ? null : { high: o.high ? Math.min(HILO_MAX, Math.floor(s.mult * stepMult(o.high) * 100) / 100) : null, low: o.low ? Math.min(HILO_MAX, Math.floor(s.mult * stepMult(o.low) * 100) / 100) : null, pHigh: o.high, pLow: o.low } };
}

// ---- 블랙잭 (딜러 17 이상 스탠드, 블랙잭 2.5배, 더블다운 가능, 스플릿 없음) ----
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'], SUITS = ['S', 'H', 'D', 'C'];
function drawCard(rng) { return RANKS[rng.int(13)] + SUITS[rng.int(4)]; } // 매 장 무작위(무한 덱)
function handValue(cards) {
  let total = 0, aces = 0;
  for (const c of cards) { const r = c.slice(0, -1); if (r === 'A') { aces++; total += 11; } else total += ['J', 'Q', 'K'].includes(r) ? 10 : Number(r); }
  while (total > 21 && aces) { total -= 10; aces--; }
  return total;
}
const isBJ = (cards) => cards.length === 2 && handValue(cards) === 21;

function bjStart(rng, bet) {
  const s = { bet, player: [drawCard(rng), drawCard(rng)], dealer: [drawCard(rng), drawCard(rng)], doubled: false, done: false, result: null, mult: 0 };
  if (isBJ(s.player) || isBJ(s.dealer)) bjFinish(s, rng, true);
  return s;
}
function bjFinish(s, rng, natural) {
  const p = handValue(s.player);
  if (!natural && p <= 21) while (handValue(s.dealer) < 17) s.dealer.push(drawCard(rng));
  const d = handValue(s.dealer), pbj = isBJ(s.player) && !s.doubled, dbj = isBJ(s.dealer);
  if (p > 21) { s.result = 'bust'; s.mult = 0; }
  else if (pbj && dbj) { s.result = 'push'; s.mult = 1; }
  else if (pbj) { s.result = 'blackjack'; s.mult = 2.5; }
  else if (dbj) { s.result = 'lose'; s.mult = 0; }
  else if (d > 21 || p > d) { s.result = 'win'; s.mult = 2; }
  else if (p === d) { s.result = 'push'; s.mult = 1; }
  else { s.result = 'lose'; s.mult = 0; }
  s.done = true;
  return s;
}
function bjAction(rng, s, action) {
  if (!s || s.done) bad('진행 중인 블랙잭이 없어요.');
  if (action === 'hit') { s.player.push(drawCard(rng)); if (handValue(s.player) > 21) bjFinish(s, rng); else if (handValue(s.player) === 21) bjFinish(s, rng); }
  else if (action === 'stand') bjFinish(s, rng);
  else if (action === 'double') {
    if (s.player.length !== 2) bad('더블은 처음 두 장일 때만 돼요.');
    s.doubled = true; s.bet *= 2; s.player.push(drawCard(rng)); bjFinish(s, rng);
  } else bad('히트, 스탠드, 더블 중에서 고르세요.');
  return s;
}
// 손님에게 보여 줄 모습: 끝나기 전에는 딜러 두 번째 카드를 가린다
function bjView(s) {
  if (!s) return null;
  return { bet: s.bet, player: s.player, dealer: s.done ? s.dealer : [s.dealer[0], '??'], playerValue: handValue(s.player), dealerValue: s.done ? handValue(s.dealer) : null, done: s.done, result: s.result, mult: s.mult, canDouble: !s.done && s.player.length === 2 };
}

module.exports = { LADDER, YUT, HILO_MAX, hiloStart, hiloAction, hiloView, hiloOdds, WHEEL, GameError, cryptoRng, PAY, SLOT, SIMPLE, slotPay, rouletteWins, handValue, bjStart, bjAction, bjView, RED };
