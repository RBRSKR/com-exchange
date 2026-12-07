'use strict';
// 사람끼리 하는 게임 규칙: 오목(15×15, 다섯 개 이상 이으면 승리, 흑 먼저)과 가위바위보.
const N = 15;
const RPS = ['rock', 'paper', 'scissors'];
const BEATS = { rock: 'scissors', paper: 'rock', scissors: 'paper' };
const FEE_PCT = 5;
const TIMEOUT = { gomoku: 120000, rps: 60000 };   // 한 수(한 번 내기) 제한 시간
const OPEN_TTL = 30 * 60000;                        // 아무도 안 들어오면 30분 뒤 방 닫힘

class PvpError extends Error {}
const bad = (m) => { throw new PvpError(m); };

const winPrize = (stake) => Math.floor(stake * 2 * (100 - FEE_PCT) / 100);

function newState(game) {
  if (game === 'gomoku') return { board: '.'.repeat(N * N), turn: 'host', moves: 0, last: null, line: null };
  if (game === 'rps') return { host: null, guest: null, rounds: [] };
  bad('없는 게임이에요.');
}

function fiveFrom(board, x, y, c) {
  for (const [dx, dy] of [[1, 0], [0, 1], [1, 1], [1, -1]]) {
    const cells = [[x, y]];
    for (const s of [1, -1]) {
      let i = x + dx * s, j = y + dy * s;
      while (i >= 0 && i < N && j >= 0 && j < N && board[j * N + i] === c) { cells.push([i, j]); i += dx * s; j += dy * s; }
    }
    if (cells.length >= 5) return cells.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  }
  return null;
}

// 결과: { state, done, winner: 'host'|'guest'|null(무승부), next } — next는 다음에 둘 사람
function gomokuMove(st, who, x, y) {
  if (st.turn !== who) bad('지금은 상대 차례예요.');
  if (!(Number.isInteger(x) && Number.isInteger(y) && x >= 0 && x < N && y >= 0 && y < N)) bad('판 밖이에요.');
  const k = y * N + x;
  if (st.board[k] !== '.') bad('이미 돌이 있는 자리예요.');
  const c = who === 'host' ? 'B' : 'W';
  const board = st.board.slice(0, k) + c + st.board.slice(k + 1);
  const line = fiveFrom(board, x, y, c), moves = st.moves + 1;
  const next = who === 'host' ? 'guest' : 'host';
  const state = { board, turn: line ? null : next, moves, last: [x, y], line };
  if (line) return { state, done: true, winner: who };
  if (moves >= N * N) return { state: { ...state, turn: null }, done: true, winner: null };
  return { state, done: false };
}

function rpsMove(st, who, choice) {
  if (!RPS.includes(choice)) bad('가위, 바위, 보 중에서 골라 주세요.');
  if (st[who]) bad('이미 냈어요. 상대를 기다리는 중이에요.');
  const state = { ...st, rounds: st.rounds.slice(), [who]: choice };
  if (!state.host || !state.guest) return { state, done: false };
  state.rounds.push([state.host, state.guest]);
  if (state.host === state.guest) { state.host = null; state.guest = null; return { state, done: false, tie: true }; } // 비기면 다시
  return { state, done: true, winner: BEATS[state.host] === state.guest ? 'host' : 'guest' };
}

// 상대에게 보여 줄 상태 (가위바위보는 둘 다 내기 전까지 상대 선택을 숨김)
function viewState(game, st, me) {
  if (game !== 'rps') return st;
  const other = me === 'host' ? 'guest' : 'host';
  return { mine: me ? st[me] : null, otherReady: !!st[other], rounds: st.rounds, host: undefined, guest: undefined };
}

// 지금 누구를 기다리는지 (시간 초과 판정용)
function waitingOn(game, st) {
  if (game === 'gomoku') return st.turn ? [st.turn] : [];
  return ['host', 'guest'].filter((w) => !st[w]);
}

module.exports = { N, RPS, FEE_PCT, TIMEOUT, OPEN_TTL, PvpError, winPrize, newState, gomokuMove, rpsMove, viewState, waitingOn, fiveFrom };
