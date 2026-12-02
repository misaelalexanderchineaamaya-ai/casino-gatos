"use strict";
// Servidor del casino online de "Solo un juego de gatos".
// Sin dependencias: SSE para recibir y POST para actuar.
// Arranque: node server.js  (PORT opcional, por defecto 8787)

const http = require("http");
const crypto = require("crypto");

const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || "0.0.0.0";
const FAST = process.env.CASINO_FAST === "1";
const T = FAST
  ? { rouBet: 10000, rouSpin: 5000, rouWait: 2000, bjBet: 12000, bjResult: 6000, turn: 10000,
      pokerTurn: 8000, pokerResult: 5000 }
  : { rouBet: 30000, rouSpin: 8000, rouWait: 4000, bjBet: 20000, bjResult: 9000, turn: 20000,
      pokerTurn: 15000, pokerResult: 9000 };

const WHEEL_ORDER = [0, 32, 15, 19, 4, 21, 2, 25, 17, 34, 6, 27, 13, 36, 11, 30, 8, 23, 10, 5,
  24, 16, 33, 1, 20, 14, 31, 9, 22, 18, 29, 7, 28, 12, 35, 3, 26];
const RED_NUMBERS = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
const SLOT_SYMBOLS = 6; // 🐟 🐱 🦴 ⭐ 🔔 7

const RANKS = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
const SUITS = ["♠", "♥", "♦", "♣"];

const MIN_BET = 10;
const MAX_BET = 100000;
const MAX_ROUND_BET = 1000000;
const MAX_NAME = 16;
const MAX_PLAYERS = 60;

function rint(n) { return crypto.randomInt(n); }
function now() { return Date.now(); }
function clampInt(v, lo, hi) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= lo && n <= hi ? n : null;
}
function wheelColor(n) { return n === 0 ? "green" : (RED_NUMBERS.has(n) ? "red" : "black"); }
function rouletteWin(key, n) {
  if (typeof key !== "string") return false;
  if (key.startsWith("n:")) {
    const num = Number(key.slice(2));
    return Number.isInteger(num) && num >= 0 && num <= 36 && num === n;
  }
  switch (key) {
    case "red": return n !== 0 && wheelColor(n) === "red";
    case "black": return n !== 0 && wheelColor(n) === "black";
    case "green": return n === 0;
    case "even": return n !== 0 && n % 2 === 0;
    case "odd": return n % 2 === 1;
    case "low": return n >= 1 && n <= 18;
    case "high": return n >= 19 && n <= 36;
    case "d1": return n >= 1 && n <= 12;
    case "d2": return n >= 13 && n <= 24;
    case "d3": return n >= 25 && n <= 36;
  }
  return false;
}
function rouletteMult(key) {
  if (key.startsWith("n:")) return 36;
  if (key === "green") return 15;
  if (key[0] === "d") return 3;
  return 2;
}
function validBetKey(key) {
  if (typeof key !== "string" || key.length > 8) return false;
  if (/^n:(\d|1\d|2\d|3[0-6])$/.test(key)) return true;
  return ["red", "black", "green", "even", "odd", "low", "high", "d1", "d2", "d3"].includes(key);
}

// ------------------------------------------------------------------ clientes
const clients = new Map(); // cid -> {cid, name, game, res, actions, lastSpin}
const feedLog = [];

function sse(client, obj) {
  try {
    client.res.write("data: " + JSON.stringify(obj) + "\n\n");
  } catch (e) { /* conexión caída */ }
}
function send(cid, obj) {
  const c = clients.get(cid);
  if (c) sse(c, obj);
}
function broadcast(obj) {
  for (const c of clients.values()) sse(c, obj);
}
function presence() {
  const players = [...clients.values()].map(c => ({ name: c.name, game: c.game }));
  broadcast({ t: "presence", players });
}
function feed(msg) {
  feedLog.push(msg);
  if (feedLog.length > 6) feedLog.shift();
  broadcast({ t: "feed", msg });
}

// ------------------------------------------------------------------ ruleta
const rou = {
  phase: "betting", endsAt: now() + T.rouBet, idx: null, number: null,
  bets: new Map(), totals: {}, totalsAt: 0, dirty: false,
};

function rouTotals() {
  const totals = {};
  for (const bet of rou.bets.values()) {
    for (const k in bet) totals[k] = (totals[k] || 0) + bet[k];
  }
  return totals;
}
function rouPublic(extra) {
  return Object.assign({
    t: "rou", phase: rou.phase, endsAt: rou.endsAt, number: rou.number, totals: rou.totals,
  }, extra || {});
}
function rouSend() { broadcast(rouPublic()); }
function rouBroadcastTotals(force) {
  if (!force && !rou.dirty) return;
  const at = now();
  if (!force && at - rou.totalsAt < 400) return;
  rou.totalsAt = at;
  rou.dirty = false;
  rou.totals = rouTotals();
  rouSend();
}
function rouStartBetting() {
  rou.phase = "betting";
  rou.endsAt = now() + T.rouBet;
  rou.idx = null;
  rou.number = null;
  rou.bets.clear();
  rou.totals = {};
  rou.dirty = false;
  rouBroadcastTotals(true);
}
function rouStartSpin() {
  rou.phase = "spin";
  rou.idx = rint(WHEEL_ORDER.length);
  rou.number = WHEEL_ORDER[rou.idx];
  rou.endsAt = now() + T.rouSpin;
  rou.totals = rouTotals();
  rou.dirty = false;
  rouSend();
}
function rouFinish() {
  rou.phase = "wait";
  rou.endsAt = now() + T.rouWait;
  const number = rou.number;
  for (const [cid, bets] of rou.bets) {
    let total = 0, payout = 0;
    for (const k in bets) {
      total += bets[k];
      if (rouletteWin(k, number)) payout += bets[k] * rouletteMult(k);
    }
    send(cid, { t: "rouSettle", payout, total, number });
    const c = clients.get(cid);
    if (c && payout >= 2000) feed(c.name + " ganó " + payout + " peces en la ruleta");
  }
  rou.bets.clear();
  rou.totals = {};
  rouSend();
}
function tickRoulette() {
  const at = now();
  if (at < rou.endsAt) {
    if (rou.phase === "betting" && rou.dirty) rouBroadcastTotals(false);
    return;
  }
  if (rou.phase === "betting") rouStartSpin();
  else if (rou.phase === "spin") rouFinish();
  else rouStartBetting();
}

// ------------------------------------------------------------------ blackjack
const bj = {
  phase: "betting", endsAt: now() + T.bjBet, seats: [null, null, null, null],
  dealer: [], hidden: false, turn: -1, turnEndsAt: 0, shoe: [],
};

function bjValue(hand) {
  let total = 0, aces = 0;
  for (const card of hand || []) {
    if (card.r === "A") { total += 11; aces++; }
    else if (card.r === "J" || card.r === "Q" || card.r === "K") total += 10;
    else total += Number(card.r);
  }
  while (total > 21 && aces > 0) { total -= 10; aces--; }
  return total;
}
function bjShuffle() {
  const deck = [];
  for (let d = 0; d < 6; d++) for (const s of SUITS) for (const r of RANKS) deck.push({ r, s });
  for (let i = deck.length - 1; i > 0; i--) {
    const j = rint(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  bj.shoe = deck;
}
function bjCard() {
  if (!bj.shoe || bj.shoe.length < 30) bjShuffle();
  return bj.shoe.pop();
}
function bjPublicFor(cid) {
  const seats = bj.seats.map(s => s ? {
    name: s.name, bet: s.bet, cards: s.cards, status: s.status,
    payout: s.payout || 0, msg: s.msg || "",
  } : null);
  const dealerCards = bj.hidden ? (bj.dealer.length ? [bj.dealer[0]] : []) : bj.dealer;
  return {
    t: "bj", phase: bj.phase, endsAt: bj.endsAt, turn: bj.turn, turnEndsAt: bj.turnEndsAt,
    dealer: { cards: dealerCards, hidden: bj.hidden && bj.dealer.length > 0 },
    seats, youSeat: bj.seats.findIndex(s => s && s.cid === cid), count: bj.seats.filter(Boolean).length,
  };
}
function bjSendAll() {
  for (const c of clients.values()) sse(c, bjPublicFor(c.cid));
}
function bjStartBetting() {
  bj.phase = "betting";
  bj.endsAt = now() + T.bjBet;
  bj.seats = [null, null, null, null];
  bj.dealer = [];
  bj.hidden = false;
  bj.turn = -1;
  bj.turnEndsAt = 0;
  bjSendAll();
}
function bjNextTurn() {
  const idx = bj.seats.findIndex(s => s && s.status === "playing");
  if (idx === -1) { bjResolve(); return; }
  bj.turn = idx;
  bj.turnEndsAt = now() + T.turn;
  bjSendAll();
}
function bjDeal() {
  const seated = bj.seats.filter(Boolean);
  if (!seated.length) { bjStartBetting(); return; }
  bj.dealer = [bjCard(), bjCard()];
  bj.hidden = true;
  for (const s of seated) {
    s.cards = [bjCard(), bjCard()];
    s.status = bjValue(s.cards) === 21 ? "blackjack" : "playing";
    s.payout = 0;
    s.msg = "";
  }
  bj.phase = "playing";
  bj.endsAt = now() + T.turn;
  bjNextTurn();
}
function bjDealerPlay() {
  bj.hidden = false;
  while (bjValue(bj.dealer) < 17) bj.dealer.push(bjCard());
}
function bjResolve() {
  bjDealerPlay();
  const d = bjValue(bj.dealer);
  const dealerNatural = d === 21 && bj.dealer.length === 2;
  for (let i = 0; i < bj.seats.length; i++) {
    const s = bj.seats[i];
    if (!s) continue;
    const p = bjValue(s.cards);
    let payout = 0, msg = "";
    if (s.status === "bust" || p > 21) {
      msg = "Te pasaste (" + p + ")";
    } else if (s.status === "blackjack") {
      if (dealerNatural) { payout = s.bet; msg = "Empate con blackjack"; }
      else { payout = Math.round(s.bet * 2.5); msg = "¡Blackjack!"; }
    } else if (dealerNatural) {
      msg = "Blackjack de la banca";
    } else if (d > 21) {
      payout = s.bet * 2; msg = "La banca se pasa (" + d + ")";
    } else if (p > d) {
      payout = s.bet * 2; msg = "Ganas " + p + " a " + d;
    } else if (p === d) {
      payout = s.bet; msg = "Empate a " + p;
    } else {
      msg = "Pierdes " + p + " a " + d;
    }
    s.payout = payout;
    s.msg = msg;
    s.status = "done";
    if (s.cid) send(s.cid, { t: "bjSettle", seat: i, payout, msg });
    const c = s.cid ? clients.get(s.cid) : null;
    if (c && payout > s.bet) feed(c.name + " ganó " + (payout - s.bet) + " peces al blackjack");
  }
  bj.phase = "result";
  bj.endsAt = now() + T.bjResult;
  bj.turn = -1;
  bj.turnEndsAt = 0;
  bjSendAll();
}
function bjAdvanceFrom(idx) {
  if (bj.turn !== idx) return;
  const next = bj.seats.findIndex((s, i) => i > idx && s && s.status === "playing");
  if (next === -1) { bjResolve(); return; }
  bj.turn = next;
  bj.turnEndsAt = now() + T.turn;
  bjSendAll();
}
function bjAutoStand() {
  const s = bj.seats[bj.turn];
  if (!s) { bj.turn = -1; bjResolve(); return; }
  if (s.status === "playing") s.status = "stood";
  bjAdvanceFrom(bj.turn);
}
function tickBlackjack() {
  const at = now();
  if (bj.phase === "betting") {
    if (at >= bj.endsAt) bjDeal();
  } else if (bj.phase === "playing") {
    if (bj.turn >= 0 && at >= bj.turnEndsAt) bjAutoStand();
  } else if (bj.phase === "result") {
    if (at >= bj.endsAt) bjStartBetting();
  }
}

// ------------------------------------------------------------------ póker
const POKER_SEATS = 4;
const POKER_BUYIN = 1000;
const POKER_MAX_STACK = 5000;
const POKER_SB = 10;
const POKER_BB = 20;
const POKER_VALS = { A: 14, K: 13, Q: 12, J: 11, "10": 10, 9: 9, 8: 8, 7: 7, 6: 6, 5: 5, 4: 4, 3: 3, 2: 2 };
const POKER_NAMES = ["Carta alta", "Pareja", "Doble pareja", "Trío", "Escalera", "Color", "Full", "Póker", "Escalera de color"];

const POKER_MAX_ROOMS = 12;
const POKER_ROOM_TTL = 5 * 60 * 1000;
const POKER_CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ";
const POKER_MAIN_ID = "main";

let pokerRoomSeq = 0;
const pokerRooms = new Map();

function pokerNewRoom(id, name, isPrivate, code) {
  return {
    id, name, isPrivate, code: code || "", createdAt: now(), lastActive: now(),
    viewers: new Set(), phase: "waiting", seats: [null, null, null, null],
    dealer: -1, community: [], deck: [], currentBet: 0, minRaise: POKER_BB,
    turn: -1, turnEndsAt: 0, endsAt: 0, handId: 0, results: [], msg: "",
  };
}
pokerRooms.set(POKER_MAIN_ID, pokerNewRoom(POKER_MAIN_ID, "Mesa principal", false, ""));

function pokerSeatOf(r, cid) {
  return r.seats.findIndex(s => s && s.cid === cid);
}
function pokerClientRoom(c) {
  return pokerRooms.get(c.pokerRoom || "") || null;
}
function cleanRoomName(raw, fallback) {
  const s = String(raw || "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 18);
  return s || fallback;
}
function pokerNewCode() {
  for (let k = 0; k < 200; k++) {
    let code = "";
    for (let i = 0; i < 4; i++) code += POKER_CODE_CHARS[rint(POKER_CODE_CHARS.length)];
    let used = false;
    for (const r of pokerRooms.values()) if (r.code === code) { used = true; break; }
    if (!used) return code;
  }
  return "";
}
function pokerPublicRooms() {
  return [...pokerRooms.values()]
    .filter(r => !r.isPrivate)
    .sort((a, b) => (a.id === POKER_MAIN_ID ? -1 : b.id === POKER_MAIN_ID ? 1 : a.createdAt - b.createdAt))
    .map(r => ({ id: r.id, name: r.name, players: r.seats.filter(Boolean).length, phase: r.phase }));
}
function pokerRoomsMsg() {
  return { t: "pokerRooms", rooms: pokerPublicRooms() };
}
function pokerBroadcastRooms() {
  const msg = pokerRoomsMsg();
  for (const c of clients.values()) sse(c, msg);
}

function pokerShuffle(r) {
  const deck = [];
  for (const s of SUITS) for (const rank of RANKS) deck.push({ r: rank, s, v: POKER_VALS[rank] });
  for (let i = deck.length - 1; i > 0; i--) {
    const j = rint(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  r.deck = deck;
}
function pokerScore5(cards) {
  const vals = cards.map(c => c.v).sort((a, b) => b - a);
  const flush = cards.every(c => c.s === cards[0].s);
  const counts = new Map();
  for (const v of vals) counts.set(v, (counts.get(v) || 0) + 1);
  const groups = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const uniq = [...new Set(vals)].sort((a, b) => b - a);
  let straightHigh = 0;
  if (uniq.length === 5) {
    if (uniq[0] - uniq[4] === 4) straightHigh = uniq[0];
    else if (uniq[0] === 14 && uniq[1] === 5 && uniq[4] === 2) straightHigh = 5;
  }
  if (flush && straightHigh) return [8, straightHigh];
  if (groups[0][1] === 4) return [7, groups[0][0], groups[1][0]];
  if (groups[0][1] === 3 && groups[1][1] === 2) return [6, groups[0][0], groups[1][0]];
  if (flush) return [5].concat(vals);
  if (straightHigh) return [4, straightHigh];
  if (groups[0][1] === 3) return [3, groups[0][0]].concat(groups.filter(g => g[1] === 1).map(g => g[0]));
  if (groups[0][1] === 2 && groups[1][1] === 2) {
    const hi = Math.max(groups[0][0], groups[1][0]);
    const lo = Math.min(groups[0][0], groups[1][0]);
    return [2, hi, lo, groups.find(g => g[1] === 1)[0]];
  }
  if (groups[0][1] === 2) return [1, groups[0][0]].concat(groups.filter(g => g[1] === 1).map(g => g[0]));
  return [0].concat(vals);
}
function pokerCmp(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] || 0, y = b[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}
function pokerBest(cards) {
  let best = null, name = "";
  for (let a = 0; a < cards.length - 4; a++)
    for (let b = a + 1; b < cards.length - 3; b++)
      for (let c = b + 1; c < cards.length - 2; c++)
        for (let d = c + 1; d < cards.length - 1; d++)
          for (let e = d + 1; e < cards.length; e++) {
            const sc = pokerScore5([cards[a], cards[b], cards[c], cards[d], cards[e]]);
            if (!best || pokerCmp(sc, best) > 0) { best = sc; name = POKER_NAMES[sc[0]]; }
          }
  return { score: best, name };
}

function pokerPot(r) {
  let pot = 0;
  for (const s of r.seats) if (s) pot += s.total;
  return pot;
}
function pokerLiveSeats(r) {
  return r.seats.map((s, i) => ({ s, i }))
    .filter(x => x.s && x.s.cards.length && x.s.status !== "folded");
}
function pokerEligible(r) {
  const out = [];
  for (let i = 0; i < POKER_SEATS; i++) {
    const s = r.seats[i];
    if (s && !s.sitOut && s.stack >= POKER_BB) out.push(i);
  }
  return out;
}
function pokerNextActive(r, after) {
  for (let k = 1; k <= POKER_SEATS; k++) {
    const i = (after + k) % POKER_SEATS;
    const s = r.seats[i];
    if (s && s.status === "active" && s.stack > 0) return i;
  }
  return -1;
}
function pokerPublicFor(r, cid) {
  const reveal = r.phase === "result";
  const me = pokerSeatOf(r, cid);
  let callAmount = 0;
  if (me >= 0 && r.turn === me) {
    const s = r.seats[me];
    callAmount = Math.min(Math.max(0, r.currentBet - s.street), s.stack);
  }
  return {
    t: "poker", phase: r.phase, handId: r.handId,
    seats: r.seats.map((s, i) => s ? {
      name: s.name, stack: s.stack, street: s.street, total: s.total,
      status: s.status, inHand: s.cards.length > 0, sitOut: !!s.sitOut,
      cards: (s.cid === cid || (reveal && s.status !== "folded")) ? s.cards : [],
      lastAction: s.lastAction || "",
    } : null),
    community: r.community, pot: pokerPot(r), dealer: r.dealer,
    currentBet: r.currentBet, minRaise: r.minRaise,
    turn: r.turn, turnEndsAt: r.turnEndsAt, endsAt: r.endsAt,
    youSeat: me, callAmount, results: reveal ? r.results : [], msg: r.msg,
    room: { id: r.id, name: r.name, isPrivate: r.isPrivate, code: r.code },
  };
}
function pokerSendAll(r) {
  for (const cid of r.viewers) {
    const c = clients.get(cid);
    if (c) sse(c, pokerPublicFor(r, cid));
  }
}
function pokerPay(s, amt) {
  amt = Math.min(amt, s.stack);
  s.stack -= amt;
  s.street += amt;
  s.total += amt;
  if (s.stack === 0) s.status = "allin";
  return amt;
}
function pokerRunout(r) {
  while (r.community.length < 5 && r.deck.length) r.community.push(r.deck.pop());
}
function pokerStartHand(r) {
  r.results = [];
  r.msg = "";
  r.turn = -1;
  r.turnEndsAt = 0;
  const elig = pokerEligible(r);
  for (const s of r.seats) {
    if (s) { s.cards = []; s.street = 0; s.total = 0; s.acted = false; s.lastAction = ""; s.status = "out"; }
  }
  if (elig.length < 2) {
    r.phase = "waiting";
    r.community = [];
    r.currentBet = 0;
    r.msg = "Esperando jugadores";
    pokerSendAll(r);
    pokerBroadcastRooms();
    return;
  }
  r.handId++;
  r.phase = "preflop";
  r.community = [];
  r.currentBet = 0;
  r.minRaise = POKER_BB;
  pokerShuffle(r);
  const fromDealer = r.dealer >= 0 ? r.dealer : POKER_SEATS - 1;
  let dealer = -1;
  for (let k = 1; k <= POKER_SEATS; k++) {
    const i = (fromDealer + k) % POKER_SEATS;
    if (elig.includes(i)) { dealer = i; break; }
  }
  let sb, bb;
  if (elig.length === 2) {
    sb = dealer;
    bb = pokerNextEligible(r, dealer, elig);
  } else {
    sb = pokerNextEligible(r, dealer, elig);
    bb = pokerNextEligible(r, sb, elig);
  }
  r.dealer = dealer;
  for (const i of elig) {
    const s = r.seats[i];
    s.cards = [r.deck.pop(), r.deck.pop()];
    s.status = "active";
  }
  pokerPay(r.seats[sb], POKER_SB);
  pokerPay(r.seats[bb], POKER_BB);
  r.currentBet = Math.max(r.seats[sb].street, r.seats[bb].street);
  r.minRaise = POKER_BB;
  const actors = r.seats.filter(s => s && s.cards.length && s.status === "active" && s.stack > 0);
  if (actors.length <= 1) {
    pokerRunout(r);
    pokerShowdown(r);
    return;
  }
  r.turn = pokerNextActive(r, bb);
  if (r.turn < 0) { pokerRunout(r); pokerShowdown(r); return; }
  r.turnEndsAt = now() + T.pokerTurn;
  pokerSendAll(r);
  pokerBroadcastRooms();
}
function pokerNextEligible(r, from, elig) {
  for (let k = 1; k <= POKER_SEATS; k++) {
    const i = (from + k) % POKER_SEATS;
    if (elig.includes(i)) return i;
  }
  return from;
}
function pokerRoundDone(r) {
  const live = pokerLiveSeats(r);
  const actors = live.map(x => x.s).filter(s => s.status === "active" && s.stack > 0);
  if (!actors.length) return true;
  return actors.every(s => s.acted && s.street === r.currentBet);
}
function pokerWinByFold(r) {
  const live = pokerLiveSeats(r);
  if (!live.length) { r.phase = "result"; r.endsAt = now() + T.pokerResult; pokerSendAll(r); return; }
  const winner = live[0];
  const amount = pokerPot(r);
  winner.s.stack += amount;
  winner.s.status = "done";
  r.results = [{ seat: winner.i, name: winner.s.name, amount, hand: "", won: true }];
  r.msg = winner.s.name + " gana " + amount + " peces";
  r.phase = "result";
  r.turn = -1;
  r.turnEndsAt = 0;
  r.endsAt = now() + T.pokerResult;
  pokerSendAll(r);
  pokerBroadcastRooms();
}
function pokerShowdown(r) {
  pokerRunout(r);
  const live = pokerLiveSeats(r);
  if (live.length <= 1) { pokerWinByFold(r); return; }
  const scored = live.map(x => {
    const best = pokerBest(x.s.cards.concat(r.community));
    return { seat: x.i, s: x.s, score: best.score, name: best.name, won: 0 };
  });
  const levels = [...new Set(live.map(x => x.s.total).filter(t => t > 0))].sort((a, b) => a - b);
  let prev = 0;
  for (const lvl of levels) {
    let amount = 0;
    for (const s of r.seats) if (s) amount += Math.max(0, Math.min(s.total, lvl) - Math.min(s.total, prev));
    const eligible = scored.filter(x => x.s.total >= lvl);
    if (amount > 0 && eligible.length) {
      let best = null;
      for (const x of eligible) if (!best || pokerCmp(x.score, best.score) > 0) best = x;
      const winners = eligible.filter(x => pokerCmp(x.score, best.score) === 0);
      const share = Math.floor(amount / winners.length);
      let odd = amount - share * winners.length;
      const order = winners.slice().sort((a, b) => {
        const da = (a.seat - r.dealer + POKER_SEATS) % POKER_SEATS;
        const db = (b.seat - r.dealer + POKER_SEATS) % POKER_SEATS;
        return da - db;
      });
      for (const w of order) {
        let got = share;
        if (odd > 0) { got++; odd--; }
        w.won += got;
      }
    }
    prev = lvl;
  }
  for (const x of scored) x.s.stack += x.won;
  const winners = scored.filter(x => x.won > 0).sort((a, b) => b.won - a.won);
  r.results = scored.map(x => ({
    seat: x.seat, name: x.s.name, amount: x.won, hand: x.name, won: x.won > 0,
  }));
  if (winners.length === 1) {
    r.msg = winners[0].s.name + " gana " + winners[0].won + " con " + winners[0].name.toLowerCase();
  } else if (winners.length > 1) {
    r.msg = "Empate: " + winners.map(w => w.s.name).join(", ") + " se reparten el bote";
  } else {
    r.msg = "Bote repartido";
  }
  r.phase = "result";
  r.turn = -1;
  r.turnEndsAt = 0;
  r.endsAt = now() + T.pokerResult;
  pokerSendAll(r);
  pokerBroadcastRooms();
}
function pokerEndStreet(r) {
  if (pokerLiveSeats(r).length <= 1) { pokerWinByFold(r); return; }
  if (r.phase === "river") { pokerShowdown(r); return; }
  r.phase = r.phase === "preflop" ? "flop" : (r.phase === "flop" ? "turn" : "river");
  const n = r.phase === "flop" ? 3 : 1;
  for (let i = 0; i < n && r.deck.length; i++) r.community.push(r.deck.pop());
  r.currentBet = 0;
  r.minRaise = POKER_BB;
  r.turn = -1;
  r.turnEndsAt = 0;
  for (const s of r.seats) {
    if (!s || !s.cards.length) continue;
    s.street = 0;
    s.acted = false;
  }
  const actors = r.seats.filter(s => s && s.cards.length && s.status === "active" && s.stack > 0);
  if (actors.length <= 1) { pokerRunout(r); pokerShowdown(r); return; }
  r.turn = pokerNextActive(r, r.dealer);
  if (r.turn < 0) { pokerRunout(r); pokerShowdown(r); return; }
  r.turnEndsAt = now() + T.pokerTurn;
  pokerSendAll(r);
}
function pokerDoAction(r, idx, action, to) {
  const s = r.seats[idx];
  if (!s) return { ok: false, err: "No estás sentado" };
  const call = Math.max(0, r.currentBet - s.street);
  if (action === "fold") {
    s.status = "folded";
    s.acted = true;
    s.lastAction = "se retira";
  } else if (action === "check") {
    if (call > 0) return { ok: false, err: "No puedes pasar: hay " + call + " por igualar" };
    s.acted = true;
    s.lastAction = "pasa";
  } else if (action === "call") {
    pokerPay(s, call);
    s.acted = true;
    s.lastAction = s.status === "allin" ? "all-in" : "iguala";
  } else if (action === "raise" || action === "allin") {
    const maxTo = s.street + s.stack;
    let target = action === "allin" ? maxTo : Math.floor(Number(to));
    if (!Number.isFinite(target)) return { ok: false, err: "Cantidad no válida" };
    target = Math.min(target, maxTo);
    const minTo = Math.min(maxTo, r.currentBet + Math.max(r.minRaise, POKER_BB));
    if (target < minTo && target < maxTo) return { ok: false, err: "La subida mínima es " + minTo };
    if (target <= r.currentBet && target < maxTo) return { ok: false, err: "Debes subir por encima de " + r.currentBet };
    const isRaise = target > r.currentBet;
    pokerPay(s, target - s.street);
    if (isRaise) {
      if (target - r.currentBet >= r.minRaise) r.minRaise = target - r.currentBet;
      r.currentBet = target;
      for (const o of r.seats) {
        if (o && o !== s && o.cards.length && o.status === "active" && o.stack > 0) o.acted = false;
      }
      s.lastAction = s.stack === 0 ? "all-in " + target : "sube a " + target;
    } else {
      s.lastAction = "all-in " + target;
    }
    s.acted = true;
  } else {
    return { ok: false, err: "Acción desconocida" };
  }
  if (pokerLiveSeats(r).length <= 1) { pokerWinByFold(r); return { ok: true }; }
  if (pokerRoundDone(r)) { pokerEndStreet(r); return { ok: true }; }
  r.turn = pokerNextActive(r, idx);
  if (r.turn < 0) { pokerEndStreet(r); return { ok: true }; }
  r.turnEndsAt = now() + T.pokerTurn;
  pokerSendAll(r);
  return { ok: true };
}
function pokerTimeout(r) {
  const idx = r.turn;
  const s = r.seats[idx];
  if (!s || s.status !== "active") return;
  const call = Math.max(0, r.currentBet - s.street);
  r.msg = "Se acabó el tiempo de " + s.name;
  pokerDoAction(r, idx, call > 0 ? "fold" : "check");
  pokerSendAll(r);
}
function pokerDisconnect(cid) {
  for (const r of pokerRooms.values()) {
    const idx = pokerSeatOf(r, cid);
    if (idx === -1) continue;
    const s = r.seats[idx];
    s.sitOut = true;
    s.disconnectedAt = now();
    if (r.phase !== "result" && r.phase !== "waiting" && s.cards.length) {
      if (s.status === "active") {
        if (r.turn === idx) pokerDoAction(r, idx, "fold");
        else {
          s.status = "folded";
          s.acted = true;
          s.lastAction = "se retira";
          if (pokerRoundDone(r)) pokerEndStreet(r); else pokerSendAll(r);
        }
      }
    }
  }
}
function pokerReconnect(cid) {
  for (const r of pokerRooms.values()) {
    const s = r.seats.find(x => x && x.cid === cid);
    if (s) { s.sitOut = false; s.away = false; s.disconnectedAt = 0; }
  }
}
function actPokerAway(c) {
  const r = pokerClientRoom(c);
  if (!r) return { ok: true };
  const idx = pokerSeatOf(r, c.cid);
  if (idx === -1) return { ok: true };
  const s = r.seats[idx];
  if (r.phase === "waiting" || r.phase === "result") {
    sse(c, { t: "pokerCashout", stack: s.stack });
    r.seats[idx] = null;
    pokerSendAll(r);
    pokerBroadcastRooms();
    return { ok: true, stack: s.stack };
  }
  s.away = true;
  s.sitOut = true;
  if (s.status === "active" && s.cards.length) {
    if (r.turn === idx) pokerDoAction(r, idx, "fold");
    else {
      s.status = "folded";
      s.acted = true;
      s.lastAction = "se retira";
      if (pokerRoundDone(r)) pokerEndStreet(r); else pokerSendAll(r);
    }
  }
  return { ok: true };
}
function pokerEnterRoom(c, r) {
  const cur = pokerClientRoom(c);
  if (cur && cur.id !== r.id) {
    if (pokerSeatOf(cur, c.cid) >= 0) return { ok: false, err: "Sal de la mesa actual antes de entrar en otra" };
    cur.viewers.delete(c.cid);
  }
  c.pokerRoom = r.id;
  r.viewers.add(c.cid);
  r.lastActive = now();
  const mine = pokerSeatOf(r, c.cid);
  if (mine >= 0) {
    const s = r.seats[mine];
    s.away = false;
    s.sitOut = false;
    s.disconnectedAt = 0;
  }
  sse(c, pokerPublicFor(r, c.cid));
  return { ok: true, room: { id: r.id, name: r.name, isPrivate: r.isPrivate, code: r.code } };
}
function actPokerCreate(c, msg) {
  const cur = pokerClientRoom(c);
  if (cur && pokerSeatOf(cur, c.cid) >= 0) return { ok: false, err: "Sal de la mesa actual antes de crear otra" };
  let count = 0;
  for (const room of pokerRooms.values()) if (room.id !== POKER_MAIN_ID) count++;
  if (count >= POKER_MAX_ROOMS) return { ok: false, err: "Hay demasiadas mesas ahora mismo" };
  const isPrivate = !!msg.private;
  const name = cleanRoomName(msg.name, "Mesa de " + c.name);
  const code = isPrivate ? pokerNewCode() : "";
  if (isPrivate && !code) return { ok: false, err: "No se pudo generar el código" };
  const r = pokerNewRoom("r" + (++pokerRoomSeq), name, isPrivate, code);
  pokerRooms.set(r.id, r);
  if (cur) cur.viewers.delete(c.cid);
  c.pokerRoom = r.id;
  r.viewers.add(c.cid);
  sse(c, pokerPublicFor(r, c.cid));
  pokerBroadcastRooms();
  return { ok: true, room: { id: r.id, name: r.name, isPrivate: r.isPrivate, code: r.code } };
}
function actPokerJoin(c, msg) {
  let r = null;
  const code = String(msg.code || "").toUpperCase().replace(/[^A-Z]/g, "");
  if (code) {
    if (code.length !== 4) return { ok: false, err: "El código tiene 4 letras" };
    for (const room of pokerRooms.values()) if (room.code === code) { r = room; break; }
    if (!r) return { ok: false, err: "No hay ninguna sala con ese código" };
  } else if (msg.room) {
    r = pokerRooms.get(String(msg.room));
    if (!r) return { ok: false, err: "Esa sala ya no existe" };
    if (r.isPrivate) return { ok: false, err: "Es una sala privada: hace falta el código" };
  } else {
    return { ok: false, err: "Elige una sala" };
  }
  return pokerEnterRoom(c, r);
}
function actPokerExit(c) {
  const r = pokerClientRoom(c);
  if (!r) { c.pokerRoom = ""; return { ok: true }; }
  r.viewers.delete(c.cid);
  actPokerAway(c);
  if (!r.seats.some(Boolean)) r.lastActive = now();
  c.pokerRoom = "";
  return { ok: true };
}
function actPokerList(c) {
  sse(c, pokerRoomsMsg());
  return { ok: true };
}
function tickPokerRoom(r) {
  const at = now();
  if (["preflop", "flop", "turn", "river"].includes(r.phase)) {
    if (r.turn >= 0 && at >= r.turnEndsAt) pokerTimeout(r);
    return;
  }
  if (r.phase === "result") {
    if (at >= r.endsAt) {
      let changed = false;
      for (let i = 0; i < POKER_SEATS; i++) {
        const s = r.seats[i];
        if (!s) continue;
        if (s.away) {
          send(s.cid, { t: "pokerCashout", stack: s.stack });
          r.seats[i] = null;
          changed = true;
        } else if (s.disconnectedAt && at - s.disconnectedAt > 180000) {
          r.seats[i] = null;
          changed = true;
        }
      }
      if (changed) pokerBroadcastRooms();
      pokerStartHand(r);
    }
    return;
  }
  if (r.phase === "waiting") {
    let changed = false;
    for (let i = 0; i < POKER_SEATS; i++) {
      const s = r.seats[i];
      if (s && s.away) {
        send(s.cid, { t: "pokerCashout", stack: s.stack });
        r.seats[i] = null;
        changed = true;
      }
    }
    if (changed) pokerBroadcastRooms();
    if (pokerEligible(r).length >= 2) pokerStartHand(r);
  }
}
function tickPokerRooms() {
  const at = now();
  for (const r of [...pokerRooms.values()]) {
    tickPokerRoom(r);
    if (r.id !== POKER_MAIN_ID && r.viewers.size === 0 && !r.seats.some(Boolean) &&
        at - r.lastActive > POKER_ROOM_TTL) {
      pokerRooms.delete(r.id);
      pokerBroadcastRooms();
    }
  }
}
function actPokerSit(c, msg) {
  let r = pokerClientRoom(c);
  if (!r) {
    r = pokerRooms.get(POKER_MAIN_ID);
    pokerEnterRoom(c, r);
  }
  if (r.phase !== "waiting" && r.phase !== "result") return { ok: false, err: "Espera a que acabe la mano" };
  const seat = clampInt(msg.seat, 0, POKER_SEATS - 1);
  if (seat === null) return { ok: false, err: "Asiento no válido" };
  if (r.seats[seat]) return { ok: false, err: "Ese asiento está ocupado" };
  if (r.seats.some(s => s && s.cid === c.cid)) return { ok: false, err: "Ya estás sentado" };
  const buyin = clampInt(msg.buyin, POKER_BUYIN, POKER_BUYIN);
  if (buyin === null) return { ok: false, err: "Buy-in no válido" };
  r.seats[seat] = {
    cid: c.cid, name: c.name, stack: POKER_BUYIN, street: 0, total: 0,
    cards: [], status: "out", acted: false, lastAction: "", sitOut: false,
  };
  pokerSendAll(r);
  pokerBroadcastRooms();
  if (r.phase === "waiting" && pokerEligible(r).length >= 2) pokerStartHand(r);
  return { ok: true, seat, stack: POKER_BUYIN };
}
function actPokerLeave(c) {
  const r = pokerClientRoom(c);
  if (!r) return { ok: false, err: "No estás sentado" };
  const idx = pokerSeatOf(r, c.cid);
  if (idx === -1) return { ok: false, err: "No estás sentado" };
  if (r.phase !== "waiting" && r.phase !== "result") return { ok: false, err: "Espera a que acabe la mano" };
  const stack = r.seats[idx].stack;
  sse(c, { t: "pokerCashout", stack });
  r.seats[idx] = null;
  pokerSendAll(r);
  pokerBroadcastRooms();
  return { ok: true, stack };
}
function actPokerRebuy(c) {
  const r = pokerClientRoom(c);
  if (!r) return { ok: false, err: "No estás sentado" };
  const s = r.seats.find(x => x && x.cid === c.cid);
  if (!s) return { ok: false, err: "No estás sentado" };
  if (r.phase !== "waiting" && r.phase !== "result") return { ok: false, err: "Espera a que acabe la mano" };
  if (s.stack >= POKER_MAX_STACK) return { ok: false, err: "Fichas al máximo" };
  const added = Math.min(POKER_BUYIN, POKER_MAX_STACK - s.stack);
  s.stack += added;
  s.sitOut = false;
  pokerSendAll(r);
  return { ok: true, added, stack: s.stack };
}
function actPoker(c, msg) {
  const r = pokerClientRoom(c);
  if (!r) return { ok: false, err: "No estás en una mesa" };
  const idx = pokerSeatOf(r, c.cid);
  if (idx === -1) return { ok: false, err: "No estás sentado" };
  if (!["preflop", "flop", "turn", "river"].includes(r.phase)) return { ok: false, err: "No es momento de apostar" };
  if (r.turn !== idx) return { ok: false, err: "No es tu turno" };
  const s = r.seats[idx];
  if (s.status !== "active" || s.stack <= 0) return { ok: false, err: "Ya no puedes actuar en esta mano" };
  return pokerDoAction(r, idx, msg.action, msg.to);
}
function actPokerBack(c) {
  const r = pokerClientRoom(c);
  if (!r) return pokerEnterRoom(c, pokerRooms.get(POKER_MAIN_ID));
  const s = r.seats.find(x => x && x.cid === c.cid);
  if (s) { s.away = false; s.sitOut = false; s.disconnectedAt = 0; }
  return { ok: true };
}

// ------------------------------------------------------------------ maquinita
const top = { day: "", list: [] };
function topDay() { return new Date().toISOString().slice(0, 10); }
function topAdd(name, win) {
  const day = topDay();
  if (top.day !== day) { top.day = day; top.list = []; }
  top.list.push({ name, win });
  top.list.sort((a, b) => b.win - a.win);
  top.list = top.list.slice(0, 5);
  broadcast({ t: "top", list: top.list });
}

// ------------------------------------------------------------------ acciones
function actRouletteBet(c, msg) {
  if (rou.phase !== "betting") return { ok: false, err: "Apuestas cerradas. Espera la próxima ronda." };
  const key = msg.key;
  const amount = clampInt(msg.amount, MIN_BET, MAX_BET);
  if (!validBetKey(key) || amount === null) return { ok: false, err: "Apuesta no válida" };
  let bets = rou.bets.get(c.cid);
  if (!bets) { bets = {}; rou.bets.set(c.cid, bets); }
  const total = Object.values(bets).reduce((a, b) => a + b, 0);
  if (total + amount > MAX_ROUND_BET) return { ok: false, err: "Máximo por ronda alcanzado" };
  bets[key] = (bets[key] || 0) + amount;
  rou.dirty = true;
  rouBroadcastTotals(false);
  return { ok: true };
}

function actBjSit(c, msg) {
  if (bj.phase !== "betting") return { ok: false, err: "La mesa ya está repartiendo" };
  const seat = clampInt(msg.seat, 0, 3);
  const bet = clampInt(msg.bet, MIN_BET, MAX_BET);
  if (seat === null || bet === null) return { ok: false, err: "Asiento o apuesta no válidos" };
  if (bj.seats[seat]) return { ok: false, err: "Ese asiento está ocupado" };
  if (bj.seats.some(s => s && s.cid === c.cid)) return { ok: false, err: "Ya estás sentado" };
  bj.seats[seat] = { cid: c.cid, name: c.name, bet, cards: [], status: "waiting", payout: 0, msg: "" };
  bjSendAll();
  return { ok: true, seat };
}

function actBjLeave(c) {
  if (bj.phase !== "betting") return { ok: false, err: "No puedes levantarte en mitad de la mano" };
  const idx = bj.seats.findIndex(s => s && s.cid === c.cid);
  if (idx === -1) return { ok: false, err: "No estás sentado" };
  bj.seats[idx] = null;
  bjSendAll();
  return { ok: true };
}

function actBj(c, msg) {
  if (bj.phase !== "playing") return { ok: false, err: "No es momento de jugar" };
  const idx = bj.turn;
  const s = bj.seats[idx];
  if (!s || s.cid !== c.cid) return { ok: false, err: "No es tu turno" };
  if (s.status !== "playing") return { ok: false, err: "Ya has terminado" };
  if (msg.type === "bjHit") {
    s.cards.push(bjCard());
    if (bjValue(s.cards) > 21) {
      s.status = "bust";
      bjAdvanceFrom(idx);
    } else {
      bj.turnEndsAt = now() + T.turn;
      bjSendAll();
    }
    return { ok: true };
  }
  if (msg.type === "bjStand") {
    s.status = "stood";
    bjAdvanceFrom(idx);
    return { ok: true };
  }
  if (msg.type === "bjDouble") {
    if (s.cards.length !== 2) return { ok: false, err: "Solo puedes doblar con dos cartas" };
    if (s.bet * 2 > MAX_BET * 2) return { ok: false, err: "Apuesta demasiado alta" };
    s.bet *= 2;
    s.cards.push(bjCard());
    s.status = bjValue(s.cards) > 21 ? "bust" : "stood";
    bjAdvanceFrom(idx);
    return { ok: true, bet: s.bet };
  }
  return { ok: false, err: "Acción desconocida" };
}

function actSlot(c, msg) {
  const bet = clampInt(msg.bet, MIN_BET, MAX_BET);
  if (bet === null) return { ok: false, err: "Apuesta no válida" };
  const at = now();
  if (c.lastSpin && at - c.lastSpin < 800) return { ok: false, err: "La máquina se está reiniciando" };
  c.lastSpin = at;
  const reels = [rint(SLOT_SYMBOLS), rint(SLOT_SYMBOLS), rint(SLOT_SYMBOLS)];
  const [x, y, z] = reels;
  let mult = 0;
  if (x === y && y === z) mult = x === 5 ? 50 : 20;
  else if (x === y || y === z || x === z) mult = 2;
  const payout = bet * mult;
  send(c.cid, { t: "slot", reels, mult, payout, bet });
  if (payout > bet) {
    feed(c.name + " ganó " + (payout - bet) + " peces en la maquinita");
    if (payout >= 1000) topAdd(c.name, payout - bet);
  }
  return { ok: true };
}

// ------------------------------------------------------------------ HTTP
function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "no-store");
}
function json(res, code, obj) {
  cors(res);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}
function cleanName(raw) {
  const s = String(raw || "")
    .replace(/[\u0000-\u001f\u007f<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME);
  return s || ("Gato" + rint(90) + 10);
}
function validCid(cid) {
  return typeof cid === "string" && /^[a-z0-9-]{8,64}$/i.test(cid);
}
function rateOk(c) {
  const at = now();
  c.actions = (c.actions || []).filter(t => at - t < 5000);
  if (c.actions.length >= 40) return false;
  c.actions.push(at);
  return true;
}

function handleEvents(req, res, url) {
  const cid = url.searchParams.get("cid");
  const name = cleanName(url.searchParams.get("name"));
  if (!validCid(cid)) return json(res, 400, { ok: false, err: "cid no válido" });
  if (clients.size >= MAX_PLAYERS && !clients.has(cid)) return json(res, 503, { ok: false, err: "Servidor lleno" });
  const old = clients.get(cid);
  if (old) { try { old.res.end(); } catch (e) { /* ignorar */ } }

  cors(res);
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write("retry: 3000\n\n");
  if (res.socket) { res.socket.setNoDelay(true); res.socket.setKeepAlive(true, 30000); }

  const client = { cid, name, game: "lobby", pokerRoom: "", res, actions: [], lastSpin: 0 };
  clients.set(cid, client);
  pokerReconnect(cid);

  sse(client, { t: "welcome", you: cid, name, serverTime: now() });
  sse(client, rouPublic());
  sse(client, bjPublicFor(cid));
  sse(client, pokerRoomsMsg());
  sse(client, { t: "top", list: top.list });
  for (const f of feedLog) sse(client, { t: "feed", msg: f });
  presence();

  const ping = setInterval(() => {
    try { res.write(": ping\n\n"); } catch (e) { /* ignorar */ }
  }, 15000);
  req.on("close", () => {
    clearInterval(ping);
    const cur = clients.get(cid);
    if (cur && cur.res === res) {
      clients.delete(cid);
      const seatIdx = bj.seats.findIndex(s => s && s.cid === cid);
      if (seatIdx >= 0) {
        if (bj.phase === "betting") bj.seats[seatIdx] = null;
        else if (bj.seats[seatIdx].status === "playing") bjAutoStand();
      }
      pokerDisconnect(cid);
      const room = pokerRooms.get(cur.pokerRoom || "");
      if (room) {
        room.viewers.delete(cid);
        if (!room.seats.some(Boolean)) room.lastActive = now();
      }
      presence();
    }
  });
}

function handleAct(req, res) {
  let body = "";
  req.setEncoding("utf8");
  req.on("data", chunk => {
    body += chunk;
    if (body.length > 2048) { try { req.destroy(); } catch (e) { /* ignorar */ } }
  });
  req.on("end", () => {
    let msg;
    try { msg = JSON.parse(body || "{}"); } catch (e) { return json(res, 400, { ok: false, err: "JSON no válido" }); }
    const c = clients.get(String(msg.cid || ""));
    if (!c) return json(res, 409, { ok: false, err: "Sin conexión con la sala" });
    if (!rateOk(c)) return json(res, 429, { ok: false, err: "Demasiadas acciones seguidas" });
    if (msg.type === "where") {
      const game = ["lobby", "roulette", "blackjack", "slots", "poker"].includes(msg.game) ? msg.game : "lobby";
      if (c.game !== game) { c.game = game; presence(); }
      return json(res, 200, { ok: true });
    }
    try {
      let out;
      if (msg.type === "rouBet") out = actRouletteBet(c, msg);
      else if (msg.type === "bjSit") out = actBjSit(c, msg);
      else if (msg.type === "bjLeave") out = actBjLeave(c);
      else if (msg.type === "bjHit" || msg.type === "bjStand" || msg.type === "bjDouble") out = actBj(c, msg);
      else if (msg.type === "slotSpin") out = actSlot(c, msg);
      else if (msg.type === "pokerCreate") out = actPokerCreate(c, msg);
      else if (msg.type === "pokerJoin") out = actPokerJoin(c, msg);
      else if (msg.type === "pokerExit") out = actPokerExit(c);
      else if (msg.type === "pokerList") out = actPokerList(c);
      else if (msg.type === "pokerSit") out = actPokerSit(c, msg);
      else if (msg.type === "pokerLeave") out = actPokerLeave(c);
      else if (msg.type === "pokerRebuy") out = actPokerRebuy(c);
      else if (msg.type === "pokerAway") out = actPokerAway(c);
      else if (msg.type === "pokerBack") out = actPokerBack(c);
      else if (msg.type === "pokerAct") out = actPoker(c, msg);
      else out = { ok: false, err: "Acción desconocida" };
      json(res, out.ok ? 200 : 400, out);
    } catch (e) {
      json(res, 500, { ok: false, err: "Error del servidor" });
    }
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  if (req.method === "OPTIONS") { cors(res); res.writeHead(204); return res.end(); }
  if (req.method === "GET" && url.pathname === "/events") return handleEvents(req, res, url);
  if (req.method === "POST" && url.pathname === "/act") return handleAct(req, res);
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/salud" || url.pathname === "/health")) {
    const mainRoom = pokerRooms.get(POKER_MAIN_ID);
    let pokerSeats = 0;
    for (const r of pokerRooms.values()) pokerSeats += r.seats.filter(Boolean).length;
    return json(res, 200, {
      ok: true, players: clients.size, roulette: rou.phase, blackjack: bj.phase,
      seats: bj.seats.filter(Boolean).length,
      poker: mainRoom ? mainRoom.phase : "waiting",
      pokerRooms: pokerRooms.size, pokerSeats, up: Math.round(process.uptime()),
    });
  }
  json(res, 404, { ok: false, err: "No encontrado" });
});

setInterval(() => {
  tickRoulette();
  tickBlackjack();
  tickPokerRooms();
}, 250);

// arranque de las mesas
rouStartBetting();
bjStartBetting();
tickPokerRooms();

server.listen(PORT, HOST, () => {
  console.log("Casino online escuchando en " + HOST + ":" + PORT + (FAST ? " (modo rápido)" : ""));
});
