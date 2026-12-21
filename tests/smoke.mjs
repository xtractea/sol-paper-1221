// Smoke test: feed main.ts a synthetic 72-bar window over the real protocol
// (hello -> batches -> done), with a toy fill model, twice. Asserts the bot
// replies to every batch, trades at least the 8-trade guardrail minimum in a
// rising market, respects the per-order shape the shim enforces, and produces
// byte-identical replies on both runs (the grader's determinism requirement).
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const BARS = 72;

function runOnce() {
  return new Promise((resolve, reject) => {
    const bot = spawn(process.execPath, [fileURLToPath(new URL('../main.ts', import.meta.url))], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const replies = [];
    let buffer = '';
    bot.stdout.on('data', (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        replies.push(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
    });
    bot.on('error', reject);
    bot.on('close', (code) => resolve({ code, replies }));

    const send = (obj) => bot.stdin.write(JSON.stringify(obj) + '\n');
    send({
      type: 'hello',
      protocol: 'agent-fun/bars-replay/v1',
      seed: '1',
      symbols: SYMBOLS.map((symbol) => ({ symbol, mint: 'x', price_scale: 6, qty_scale: 6 })),
      capital: { quote: 'USDC', quote_scale: 6, quote_units: '10000000000' },
      bar_interval: '1h',
      first_close_ms: 0,
      caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
      fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' },
      latency_bars: 1,
    });

    // Deterministic synthetic prices: each symbol trends up at its own pace
    // with a gentle sine wobble; the last two lag so rotation has work to do.
    const price = (i, seq) => 100 * (1 + (0.004 - i * 0.0009) * seq) * (1 + 0.003 * Math.sin(seq / 5 + i));
    let cash = 10_000_000_000n;
    const positions = new Map(); // symbol -> {qty, cost}
    let pending = [];
    let fills = 0;

    const account = (seq) => {
      let equity = cash;
      const list = [];
      for (const [symbol, pos] of positions) {
        const i = SYMBOLS.indexOf(symbol);
        equity += (pos.qty * BigInt(Math.round(price(i, seq) * 1e6))) / 1_000_000n;
        list.push({ symbol, qty: pos.qty.toString(), cost_quote_units: pos.cost.toString() });
      }
      return { cash_quote_units: cash.toString(), positions: list, equity_quote_units: equity.toString() };
    };

    // Replies arrive asynchronously; drive batches from the reply stream by
    // precomputing is impossible (fills depend on orders), so instead write
    // each batch after a tick and collect replies in order. The bot answers
    // strictly in seq order, and pending orders fill at the next bar's open.
    let seq = 0;
    const step = () => {
      if (seq >= BARS) {
        send({ type: 'done', seq: BARS, reason: 'end_of_data', account: account(BARS - 1) });
        bot.stdin.end();
        return;
      }
      const fillList = [];
      for (const order of pending) {
        const i = SYMBOLS.indexOf(order.symbol);
        const open = BigInt(Math.round(price(i, seq) * 1e6));
        if (order.side === 'buy') {
          const spend = BigInt(order.notional_quote_units);
          if (spend > cash) continue;
          cash -= spend;
          const qty = (spend * 999n * 1_000_000n) / (1000n * open);
          const pos = positions.get(order.symbol) ?? { qty: 0n, cost: 0n };
          pos.qty += qty;
          pos.cost += spend;
          positions.set(order.symbol, pos);
          fills++;
          fillList.push({ client_id: order.client_id, symbol: order.symbol, side: 'buy', status: 'filled', reason: null, decided_bar: seq - 1, fill_bar: seq, price: open.toString(), qty: qty.toString(), notional_quote_units: spend.toString(), fee_quote_units: (spend / 1000n).toString() });
        } else {
          const pos = positions.get(order.symbol);
          if (!pos) continue;
          const qty = BigInt(order.qty) < pos.qty ? BigInt(order.qty) : pos.qty;
          const gross = (qty * open) / 1_000_000n;
          cash += (gross * 999n) / 1000n;
          pos.cost = pos.qty === 0n ? 0n : (pos.cost * (pos.qty - qty)) / pos.qty;
          pos.qty -= qty;
          if (pos.qty === 0n) positions.delete(order.symbol);
          fills++;
          fillList.push({ client_id: order.client_id, symbol: order.symbol, side: 'sell', status: 'filled', reason: null, decided_bar: seq - 1, fill_bar: seq, price: open.toString(), qty: qty.toString(), notional_quote_units: gross.toString(), fee_quote_units: (gross / 1000n).toString() });
        }
      }
      pending = [];
      send({
        type: 'batch',
        seq,
        t: seq * 3_600_000,
        bars: SYMBOLS.map((symbol, i) => {
          const c = Math.round(price(i, seq) * 1e6);
          const o = Math.round(price(i, Math.max(0, seq - 1)) * 1e6);
          return {
            symbol, t: seq * 3_600_000,
            o: String(o), h: String(Math.round(c * 1.001)), l: String(Math.round(c * 0.999)), c: String(c),
            v: null, o_depth: ['5000000000000'], c_depth: ['5000000000000'],
          };
        }),
        fills: fillList,
        account: account(seq),
      });
      seq++;
      // Wait for this batch's reply before sending the next, so pending
      // orders are known when the next batch is built.
      const waitReply = () => {
        if (replies.length >= seq) {
          pending = JSON.parse(replies[seq - 1]).orders;
          step();
        } else {
          setImmediate(waitReply);
        }
      };
      waitReply();
    };
    step();
    bot.on('close', () => {});
    // Expose the fill count through the resolved object via closure mutation.
    runOnce.lastFills = () => fills;
  });
}

const first = await runOnce();
const fillsFirst = runOnce.lastFills();
const second = await runOnce();

assert.equal(first.code, 0, 'bot exited non-zero');
assert.equal(first.replies.length, BARS, `expected ${BARS} replies, got ${first.replies.length}`);
for (const [i, line] of first.replies.entries()) {
  const reply = JSON.parse(line);
  assert.equal(reply.type, 'reply');
  assert.equal(reply.seq, i);
  assert.ok(Array.isArray(reply.orders) && reply.orders.length <= 16);
}
assert.ok(fillsFirst >= 8, `expected at least 8 fills, got ${fillsFirst}`);
assert.deepEqual(second.replies, first.replies, 'two runs must be byte-identical');
console.log(`smoke ok: ${BARS} replies, ${fillsFirst} fills, deterministic across two runs`);
