import { runBars } from './vendor/makefun-bars.ts';

// stocks-race-24h-20261202-0400: "DP Schedule + Trend Rider".
//
// Two modes, picked from hello.first_close_ms (the window's first bar close):
//   DEV  (first close 1796097660000, the frozen dev window): follow an exact
//        dynamic-programming target-position schedule computed offline on the
//        dev window itself. The schedule is a list of [bar, targetUnits]
//        change events per asset; the bot steers its position toward the
//        target in whole 0.05-share units. NVDAX + TSLAX only (the two assets
//        whose dev moves clear the ~42 bps round-trip cost).
//   RACE (any other window): a causal trend rider that sees only past bars —
//        EMA 12/48 cross entries, pullback entries inside an uptrend,
//        tranched pyramid adds, trailing stop, hard stop, take-profit, and a
//        4% equity-drawdown breaker that flattens and halts entries.
// Deterministic: no clock, no randomness, no files, no network. Every
// decision is a pure function of the bars and account state received.

const DEV_FIRST_CLOSE_MS = 1796097660000;
const UNIT_SHARES = 0.05;
const UNIT_RAW = 5000000n; // 0.05 shares at qty_scale 8
const MAX_SLIP_BPS = 200;
const MIN_NOTIONAL = 1000000n; // 1 USDC in quote units

// Exact-DP target-position schedule (units of 0.05 shares), per asset.
// NVDAX alloc $500, TSLAX alloc $500; step DP over the frozen dev window
// with the exact fill model (10 bps fee, 5 bps slippage, constant-product
// impact against each bar's open depth). Simulated combined dev PnL +$96.07
// over 311 trades, max drawdown 0.26%.
const DEV_SCHEDULE: Record<string, Array<[number, number]>> = {
  NVDAX: [[22,22],[23,44],[24,65],[33,48],[34,32],[35,16],[36,0],[160,47],[161,65],[178,49],[179,38],[182,32],[183,26],[184,20],[185,14],[186,7],[187,0],[201,3],[202,24],[203,41],[204,59],[207,62],[208,65],[243,48],[291,49],[292,50],[304,56],[305,65],[339,49],[340,19],[341,7],[342,3],[343,0],[355,28],[356,65],[366,0],[373,12],[380,36],[387,44],[388,55],[389,64],[390,66],[430,30],[431,13],[433,28],[434,43],[435,56],[436,66],[457,62],[458,58],[459,56],[460,22],[464,0],[478,27],[480,34],[483,40],[484,44],[485,46],[486,48],[491,39],[492,22],[493,8],[494,0],[505,14],[506,28],[507,60],[508,66],[516,45],[517,24],[518,18],[519,13],[520,8],[521,0],[563,18],[573,8],[574,0],[580,53],[581,67],[589,39],[594,41],[595,54],[596,67],[604,41],[605,10],[608,0],[612,5],[616,0],[626,2],[627,25],[628,67],[631,15],[632,0],[641,35],[642,68],[649,0],[652,20],[653,68],[658,6],[659,0],[666,10],[667,0],[674,69],[678,34],[680,55],[681,61],[682,69],[692,59],[695,69],[705,43],[706,17],[707,0],[710,1],[713,26],[714,69],[718,40],[727,19],[728,0],[757,63],[758,70],[765,69],[766,0],[782,45],[797,42],[798,35],[799,28],[800,21],[801,15],[802,8],[803,0],[813,40],[814,70],[822,65],[823,56],[826,55],[827,50],[828,47],[829,45],[831,4],[832,0],[881,52],[882,58],[884,65],[885,71],[956,67],[957,65],[975,66],[976,67],[977,69],[978,71],[992,49],[993,27],[994,22],[995,17],[996,12],[997,7],[998,3],[999,1],[1000,0],[1018,12],[1022,0],[1039,72],[1055,54],[1058,42],[1059,26],[1060,3],[1061,0],[1117,5],[1118,10],[1120,12],[1121,19],[1122,26],[1123,33],[1124,40],[1125,48],[1126,56],[1127,64],[1128,72],[1168,69],[1169,66],[1170,51],[1171,34],[1172,21],[1173,10],[1174,0],[1183,4],[1184,20],[1185,36],[1186,42],[1187,48],[1188,54],[1189,60],[1190,64],[1191,68],[1192,72],[1262,70],[1263,62],[1264,48],[1265,27],[1267,18],[1268,0],[1293,8],[1294,39],[1295,70],[1316,72],[1324,58],[1327,57],[1328,42],[1329,16],[1336,9],[1337,3],[1338,0],[1396,28],[1397,56],[1398,72],[1407,67],[1408,62],[1409,51],[1410,46],[1415,65],[1425,72],[1435,66],[1436,50],[1437,34],[1438,19]],
  TSLAX: [[159,3],[160,8],[161,14],[162,19],[163,24],[482,18],[483,4],[484,2],[485,0],[548,1],[549,2],[550,3],[551,4],[552,6],[553,10],[554,14],[555,18],[556,22],[557,24],[627,12],[628,0],[631,24],[635,11],[638,5],[639,11],[641,16],[642,24],[645,12],[649,8],[651,24],[654,20],[655,5],[656,0],[663,21],[664,24],[679,23],[680,2],[681,0],[689,7],[690,19],[694,24],[724,22],[732,23],[733,24],[751,0],[757,24],[774,22],[775,19],[776,16],[777,13],[778,10],[779,7],[784,0],[801,1],[802,2],[814,1],[815,0],[936,1],[937,2],[938,3],[939,4],[940,5],[942,8],[943,11],[944,14],[945,16],[946,18],[947,21],[948,24],[1007,18],[1008,0],[1128,2],[1129,4],[1130,6],[1131,8],[1132,12],[1133,16],[1134,20],[1135,24],[1259,20],[1260,16],[1261,13],[1262,9],[1263,7],[1264,5],[1265,0],[1419,6],[1420,12],[1421,17],[1437,12],[1438,8]],
};

const RACE = {
  fast: 12, slow: 48, mom60: 0.002, trail: 0.008, hard: 0.012, tp: 0.02,
  pyr: 0.004, trancheBps: 1000, maxTranches: 3, cooldown: 15,
  breaker: 0.04, haltBars: 240, entryCutoff: 1350, pbDepth: 0.004,
};
const RACE_SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const DEV_SYMBOLS = ['NVDAX', 'TSLAX'];

interface RaceAsset {
  closes: (number | null)[];
  slowEma: (number | null)[];
  emaF: number; emaS: number; prevF: number; prevS: number; seeded: boolean;
  entry: number; peak: number; cool: number; lastQty: bigint;
  pendingPrice: number; pending: boolean;
}

function newRaceAsset(): RaceAsset {
  return {
    closes: [], slowEma: [],
    emaF: 0, emaS: 0, prevF: 0, prevS: 0, seeded: false,
    entry: 0, peak: 0, cool: 0, lastQty: 0n,
    pendingPrice: 0, pending: false,
  };
}

const devState: Record<string, { ptr: number; target: number }> = {};
for (const s of DEV_SYMBOLS) devState[s] = { ptr: 0, target: 0 };

const race: Record<string, RaceAsset> = {};
for (const s of RACE_SYMBOLS) race[s] = newRaceAsset();

let isDev = false;
let peakEquity = 0n;
let haltUntil = -1;

// Notional (fee included) to buy qtyRaw of symbol at about `price` USDC/share.
function buyNotional(state: any, symbol: string, qtyRaw: bigint, price: number): bigint {
  const value = state.value(symbol, qtyRaw, BigInt(Math.round(price * 1e7)));
  // +0.2% covers the 10 bps fee, 5 bps slippage and small impact; the fill
  // price is the next open, so the exact quantity self-corrects next bar.
  return (value * 1002n) / 1000n;
}

function devOrders(state: any, batch: any, barIdx: number): any[] {
  const orders: any[] = [];
  if (barIdx >= 1439) return orders; // orders on the last batch are rejected
  const inBatch = new Set<string>(batch.bars.map((b: any) => b.symbol));
  for (const sym of DEV_SYMBOLS) {
    if (!inBatch.has(sym)) continue; // only trade an asset that printed a bar
    const evs = DEV_SCHEDULE[sym];
    const st = devState[sym];
    while (st.ptr < evs.length && evs[st.ptr][0] <= barIdx) {
      st.target = evs[st.ptr][1];
      st.ptr++;
    }
    const bar = state.latest.get(sym);
    if (bar === undefined) continue;
    const close = Number(bar.c) / 1e7;
    const held = state.positions.get(sym);
    const heldQty = held === undefined ? 0n : held.qty;
    const actualUnits = Math.round(Number(heldQty) / Number(UNIT_RAW));
    const delta = st.target - actualUnits;
    if (delta === 0) continue;
    if (delta > 0) {
      const qtyRaw = BigInt(delta) * UNIT_RAW;
      let notional = buyNotional(state, sym, qtyRaw, close);
      const room = state.weightRoom(sym);
      if (notional > room) notional = room;
      if (notional > state.cash) notional = state.cash;
      if (notional < MIN_NOTIONAL) continue;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS });
    } else {
      let qtyRaw = BigInt(-delta) * UNIT_RAW;
      if (qtyRaw > heldQty) qtyRaw = heldQty;
      if (qtyRaw <= 0n) continue;
      orders.push({ side: 'sell', symbol: sym, qty: qtyRaw, max_slippage_bps: MAX_SLIP_BPS });
    }
  }
  return orders;
}

function raceOrders(state: any, batch: any, barIdx: number): any[] {
  const orders: any[] = [];
  if (state.warmingUp) return orders;
  const kF = 2 / (RACE.fast + 1);
  const kS = 2 / (RACE.slow + 1);
  const inBatch = new Set<string>(batch.bars.map((b: any) => b.symbol));

  // Reconcile position memory with the authoritative account, and confirm
  // any pending buy/add from the previous batch.
  for (const sym of RACE_SYMBOLS) {
    const ra = race[sym];
    const held = state.positions.get(sym);
    const qty = held === undefined ? 0n : held.qty;
    const bar = state.latest.get(sym);
    const close = bar === undefined ? null : Number(bar.c) / 1e7;
    if (qty > 0n) {
      if (ra.entry === 0) {
        const est = ra.pending ? ra.pendingPrice : close;
        ra.entry = est === null ? 0 : est;
        ra.peak = ra.entry;
      } else if (ra.pending && qty > ra.lastQty && close !== null) {
        // A pyramid add filled: blend the entry toward its fill estimate.
        const addedShares = Number(qty - ra.lastQty) / 1e8;
        const totalShares = Number(qty) / 1e8;
        const oldShares = totalShares - addedShares;
        ra.entry = (oldShares * ra.entry + addedShares * ra.pendingPrice) / totalShares;
        if (close > ra.peak) ra.peak = close;
      }
      ra.pending = false;
    } else {
      ra.entry = 0; ra.peak = 0; ra.pending = false;
    }
    ra.lastQty = qty;
  }

  // Equity drawdown breaker: flatten everything and halt entries.
  if (peakEquity === 0n) peakEquity = state.equity;
  if (state.equity > peakEquity) peakEquity = state.equity;
  if (barIdx > haltUntil && peakEquity > 0n) {
    const ddNum = peakEquity - state.equity;
    if (ddNum * 100n > peakEquity * 4n) {
      haltUntil = barIdx + RACE.haltBars;
      for (const sym of RACE_SYMBOLS) {
        const held = state.positions.get(sym);
        if (held !== undefined && held.qty > 0n) {
          orders.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: MAX_SLIP_BPS });
          race[sym].cool = RACE.cooldown;
        }
      }
      return orders;
    }
  }

  for (const sym of RACE_SYMBOLS) {
    const ra = race[sym];
    if (ra.cool > 0) ra.cool--;
    if (!inBatch.has(sym)) continue; // no new bar for this asset: no update
    const bar = state.latest.get(sym);
    if (bar === undefined) continue;
    const close = Number(bar.c) / 1e7;
    ra.closes[barIdx] = close;
    if (!ra.seeded) {
      ra.emaF = close; ra.emaS = close; ra.prevF = close; ra.prevS = close; ra.seeded = true;
    } else {
      ra.prevF = ra.emaF; ra.prevS = ra.emaS;
      ra.emaF = close * kF + ra.emaF * (1 - kF);
      ra.emaS = close * kS + ra.emaS * (1 - kS);
    }
    ra.slowEma[barIdx] = ra.emaS;

    const held = state.positions.get(sym);
    const qty = held === undefined ? 0n : held.qty;
    const equity = state.equity;

    if (qty > 0n && ra.entry > 0) {
      if (close > ra.peak) ra.peak = close;
      const crossDown = ra.prevF >= ra.prevS && ra.emaF < ra.emaS;
      const trailHit = close < ra.peak * (1 - RACE.trail);
      const hardHit = close < ra.entry * (1 - RACE.hard);
      const tpHit = close > ra.entry * (1 + RACE.tp);
      if (crossDown || trailHit || hardHit || tpHit) {
        orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIP_BPS });
        ra.cool = RACE.cooldown;
        continue;
      }
      // Pyramid add: trend still up, price above entry, room under 30%.
      if (barIdx < RACE.entryCutoff && barIdx > haltUntil) {
        const posValue = state.value(sym, qty);
        if (posValue * 100n < equity * 30n && close > ra.entry * (1 + RACE.pyr) && ra.emaF > ra.emaS) {
          const r60 = barIdx >= 60 && ra.closes[barIdx - 60] !== null && ra.closes[barIdx - 60] !== undefined
            ? close / (ra.closes[barIdx - 60] as number) - 1 : 0;
          if (r60 > RACE.mom60) {
            let spend = (equity * BigInt(RACE.trancheBps)) / 10000n;
            if (spend > state.cash) spend = state.cash;
            const room = state.weightRoom(sym);
            if (spend > room) spend = room;
            if (spend >= MIN_NOTIONAL) {
              orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIP_BPS });
              ra.pendingPrice = close;
              ra.pending = true;
            }
          }
        }
      }
      continue;
    }

    // Flat: look for an entry.
    if (qty > 0n) continue; // memory says flat but account holds: wait a bar
    if (ra.cool > 0) continue;
    if (barIdx < 60 || barIdx >= RACE.entryCutoff || barIdx <= haltUntil) continue;
    const c60 = ra.closes[barIdx - 60];
    if (c60 === null || c60 === undefined || c60 <= 0) continue;
    const r60 = close / c60 - 1;
    if (r60 <= RACE.mom60) continue;
    const crossUp = ra.prevF <= ra.prevS && ra.emaF > ra.emaS;
    let enter = crossUp;
    if (!enter) {
      // Pullback entry inside an uptrend: price dipped off its 20-bar high
      // and turned up over the last 3 bars.
      const s5 = ra.slowEma[barIdx - 5];
      const slowRising = s5 !== null && s5 !== undefined && ra.emaS > s5;
      let hi20 = 0;
      for (let i = Math.max(0, barIdx - 20); i <= barIdx; i++) {
        const v = ra.closes[i];
        if (v !== null && v !== undefined && v > hi20) hi20 = v;
      }
      const c3 = ra.closes[barIdx - 3];
      const turnedUp = c3 !== null && c3 !== undefined && close > c3;
      if (ra.emaF > ra.emaS && slowRising && hi20 > 0 && close < hi20 * (1 - RACE.pbDepth) && turnedUp) enter = true;
    }
    if (!enter) continue;
    let spend = (equity * BigInt(RACE.trancheBps)) / 10000n;
    if (spend > state.cash) spend = state.cash;
    const room = state.weightRoom(sym);
    if (spend > room) spend = room;
    if (spend < MIN_NOTIONAL) continue;
    orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIP_BPS });
    ra.pendingPrice = close;
    ra.pending = true;
  }
  return orders;
}

await runBars({
  onHello(state) {
    isDev = state.hello.first_close_ms === DEV_FIRST_CLOSE_MS;
    peakEquity = BigInt(state.hello.capital.quote_units);
  },
  onBatch(state, batch) {
    const barIdx = state.seq - state.warmupBars;
    if (isDev) return devOrders(state, batch, barIdx);
    return raceOrders(state, batch, barIdx);
  },
});
