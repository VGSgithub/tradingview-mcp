import { test, describe } from 'node:test';
import assert from 'node:assert';
import { mapTradeRecord, shapeTradesResult } from '../src/core/data.js';

// Fixtures captured from a live TradingView chart (BYBIT:BTCUSD.P 1h) by reading
// reportData().trades directly. These are verbatim TradingView records — the
// point of the test is that the mapping keeps working against the real shape,
// so do not "tidy" them.
const LONG_CLOSED = {
  e: { c: 'LONG', p: 45408, tm: 1707404400000, b: 927, tp: 'le' },
  q: 0.88,
  x: { c: 'Giro de media', p: 47883.5, tm: 1707728400000, b: 1017, tp: 'lx' },
  tp: { v: 2178.44, p: 0.054516826 },
  cm: 0,
};

const LONG_FIRST = {
  e: { c: 'Long', p: 42727, tm: 1704106800000, b: 11, tp: 'le' },
  q: 0.023,
  x: { c: 'Exit', p: 43000, tm: 1704214800000, b: 41, tp: 'lx' },
  tp: { v: 6.279, p: 0.0001 },
  cm: 0,
};

describe('mapTradeRecord', () => {
  test('extracts entry/exit epoch-ms timestamps', () => {
    const m = mapTradeRecord(LONG_CLOSED);
    assert.strictEqual(m.entry_time_ms, 1707404400000);
    assert.strictEqual(m.exit_time_ms, 1707728400000);
  });

  test('timestamps are epoch MILLISECONDS, not seconds or a bar index', () => {
    // Regression guard for the original defect: the tool used to surface a bar
    // INDEX (strat.ordersData().tm) as "time_index", which is unresolvable to a
    // wall-clock time and useless for walk-forward fold splitting.
    const m = mapTradeRecord(LONG_CLOSED);
    assert.ok(m.entry_time_ms > 1e12, 'expected ms-scale epoch');
    assert.notStrictEqual(m.entry_time_ms, LONG_CLOSED.e.b);
    // bar index is still available, separately
    assert.strictEqual(m.entry_bar_index, 927);
    assert.strictEqual(m.exit_bar_index, 1017);
  });

  test('derives side from the tp code without inference', () => {
    assert.strictEqual(mapTradeRecord(LONG_CLOSED).side, 'long');
    const short = { ...LONG_CLOSED, e: { ...LONG_CLOSED.e, tp: 'se' }, x: { ...LONG_CLOSED.x, tp: 'sx' } };
    assert.strictEqual(mapTradeRecord(short).side, 'short');
  });

  test('unknown or missing tp code yields null side rather than guessing', () => {
    assert.strictEqual(mapTradeRecord({ e: { tm: 1, p: 2 } }).side, null);
    assert.strictEqual(mapTradeRecord({ e: { tp: '?', tm: 1 } }).side, null);
  });

  test('carries prices, qty, comments and commission', () => {
    const m = mapTradeRecord(LONG_CLOSED);
    assert.strictEqual(m.entry_price, 45408);
    assert.strictEqual(m.exit_price, 47883.5);
    assert.strictEqual(m.qty, 0.88);
    assert.strictEqual(m.entry_comment, 'LONG');
    assert.strictEqual(m.exit_comment, 'Giro de media');
    assert.strictEqual(m.commission, 0);
    assert.strictEqual(m.profit, 2178.44);
  });

  test('an OPEN trade (no exit leg) yields null exit fields, not undefined', () => {
    const open = { e: LONG_CLOSED.e, q: 0.5, cm: 0 };
    const m = mapTradeRecord(open);
    assert.strictEqual(m.exit_time_ms, null);
    assert.strictEqual(m.exit_price, null);
    assert.strictEqual(m.exit_bar_index, null);
    assert.strictEqual(m.exit_type, null);
    // stable key set regardless of open/closed
    assert.deepStrictEqual(Object.keys(m), Object.keys(mapTradeRecord(LONG_CLOSED)));
  });

  test('does not throw on empty or malformed input', () => {
    for (const bad of [{}, { e: null, x: null }, { e: {} }]) {
      const m = mapTradeRecord(bad);
      assert.strictEqual(m.entry_time_ms, null);
      assert.strictEqual(m.side, null);
    }
  });

  test('entry timestamps land on exact hour boundaries for 1h series', () => {
    // Measured on the live chart: 777/777 entries were hour-aligned. This is the
    // property the downstream bar-alignment work depends on, so pin it.
    for (const rec of [LONG_CLOSED, LONG_FIRST]) {
      assert.strictEqual(mapTradeRecord(rec).entry_time_ms % 3600000, 0);
    }
  });

  test('mapping a sequence preserves order and monotonic time', () => {
    const seq = [LONG_FIRST, LONG_CLOSED].map(mapTradeRecord);
    assert.ok(seq[0].entry_time_ms < seq[1].entry_time_ms);
  });
});

// ── response shaping ──────────────────────────────────────────────────────
// Regression guard for a wiring bug that unit tests on the mapper alone could
// not catch: the page was changed to return raw records under `raw`, but the
// response still read `.trades`, so the mapped array was computed and discarded.
// The result carried trade_count: 3 with trades: [] and success: true — every
// field plausible in isolation.
describe('shapeTradesResult', () => {
  const RAW = { raw: [LONG_FIRST, LONG_CLOSED], total_trades: 777, strategy: 'S', source: 'internal_api' };

  test('trade_count always equals trades.length', () => {
    const r = shapeTradesResult(RAW);
    assert.strictEqual(r.trade_count, r.trades.length);
    assert.strictEqual(r.trade_count, 2);
  });

  test('returns the MAPPED records, not the raw ones', () => {
    const r = shapeTradesResult(RAW);
    assert.ok(r.trades[0].entry_time_ms, 'expected normalised field');
    assert.strictEqual(r.trades[0].e, undefined, 'raw record leaked through');
  });

  test('success is false when nothing mapped, and count agrees', () => {
    for (const empty of [{}, { raw: [] }, { raw: null }, null]) {
      const r = shapeTradesResult(empty);
      assert.strictEqual(r.success, false);
      assert.strictEqual(r.trade_count, 0);
      assert.deepStrictEqual(r.trades, []);
    }
  });

  test('passes through total_trades and the strategy diagnostics', () => {
    const r = shapeTradesResult({ ...RAW, strategy_count: 5, available_strategies: ['a', 'b'] });
    assert.strictEqual(r.total_trades, 777);
    assert.strictEqual(r.strategy, 'S');
    assert.strictEqual(r.strategy_count, 5);
    assert.deepStrictEqual(r.available_strategies, ['a', 'b']);
  });

  test('unhidden note only appears when strategies were unhidden', () => {
    assert.strictEqual(shapeTradesResult(RAW, { unhidden: [] }).unhidden_strategies, undefined);
    assert.deepStrictEqual(shapeTradesResult(RAW, { unhidden: ['X'] }).unhidden_strategies, ['X']);
  });
});
