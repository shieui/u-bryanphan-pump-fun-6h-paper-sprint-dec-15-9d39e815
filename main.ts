// Pump.fun 6H Paper Sprint — paper money only, no real funds.
// Selective early momentum: buy young curves (<=500 slots) with broad,
// buy-heavy flow (>=16 buys, >=10 buyers, >=80% buy volume, >=3 SOL bought,
// price 1.2x-2x creation), stake capped at 0.04 SOL and by the
// 1%-of-reserve order cap; scalp out at +18% / -12%, on a trailing
// give-back, after 1000 slots, or when trading goes stale.
// Tuned on the kit dev window: loose versions lost 1.25-4.65 SOL over
// 150-390 round trips (buying tops, ~1 SOL fees); this version traded
// 55 coins for about -0.16 SOL with max drawdown under 2%, meeting the
// guardrails (>=20 coins at >=0.01 SOL round trips, drawdown <=50%)
// with headroom for a shorter final window. One round trip per mint.
import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const TARGET_STAKE = BigInt(Math.floor(0.04 * SOL));
const MIN_STAKE = BigInt(Math.floor(0.012 * SOL)); // above the 0.01 round-trip bar
const MAX_AGE_SLOTS = 500; // ~5 minutes at 400ms slots
const MAX_HOLD_SLOTS = 1000; // ~30 minutes
const TAKE_PROFIT = 1.18;
const STOP_LOSS = 0.88;

interface Stats {
  createdSlot: number;
  firstPrice: number;
  buys: number;
  buyVol: number;
  sellVol: number;
  buyers: Set<string>;
  lastTradeSlot: number;
}

const stats = new Map<string, Stats>();
const traded = new Set<string>(); // one round trip per mint, never rebuy
const entrySlot = new Map<string, number>();
const peakRatio = new Map<string, number>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        stats.set(e.mint, {
          createdSlot: e.slot,
          firstPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          buys: 0,
          buyVol: 0,
          sellVol: 0,
          buyers: new Set(),
          lastTradeSlot: e.slot,
        });
      } else if (e.event === 'TradeEvent') {
        const s = stats.get(e.mint);
        if (!s) continue;
        const vol = Number(BigInt(e.quote_amount)) / SOL;
        if (e.is_buy) {
          s.buys += 1;
          s.buyVol += vol;
          s.buyers.add(e.user);
        } else {
          s.sellVol += vol;
        }
        s.lastTradeSlot = e.slot;
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // --- exits first, so slots free up for fresh entries ---
    for (const [mint, holding] of state.positions) {
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const value = Number(holding.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const ratio = value / Number(holding.cost_lamports);
      const peak = Math.max(peakRatio.get(mint) ?? ratio, ratio);
      peakRatio.set(mint, peak);
      const held = slot - (entrySlot.get(mint) ?? slot);
      const s = stats.get(mint);
      const stale = s !== undefined && slot - s.lastTradeSlot > 500;
      const trailing = peak >= 1.2 && ratio <= peak * 0.9;
      if (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS || trailing || held > MAX_HOLD_SLOTS || stale) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 2000 });
      }
    }

    // --- entries ---
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    for (const [mint, s] of stats) {
      if (orders.length >= state.hello.caps.max_orders_per_batch || slotsFree <= 0) break;
      if (traded.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
      const age = slot - s.createdSlot;
      if (age < 0 || age > MAX_AGE_SLOTS) continue;
      if (s.buys < 16 || s.buyers.size < 10) continue;
      const flow = s.buyVol + s.sellVol;
      if (flow <= 0 || s.buyVol / flow < 0.8) continue;
      if (s.buyVol < 3) continue; // real money already committed, not dust flow
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || s.firstPrice <= 0) continue;
      const multiple = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) / s.firstPrice;
      if (multiple < 1.2 || multiple > 2) continue;
      const cap = state.maxBuyLamports(mint);
      const stake = cap < TARGET_STAKE ? cap : TARGET_STAKE;
      if (stake < MIN_STAKE || free < stake + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: 1500 });
      traded.add(mint);
      entrySlot.set(mint, slot);
      free -= stake + tx;
      slotsFree -= 1;
    }

    return orders;
  },
});
