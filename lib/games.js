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
const SIMPLE = { oddeven, dice, roulette, slots, wheel };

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

module.exports = { WHEEL, GameError, cryptoRng, PAY, SLOT, SIMPLE, slotPay, rouletteWins, handValue, bjStart, bjAction, bjView, RED };
