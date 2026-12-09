import test from 'node:test';
import assert from 'node:assert/strict';
import { ByteMeter } from '../budget/meter.js';
import { BriefShelf } from '../budget/shelf.js';
import { decodeBrief } from '../catalog/brief.js';
import { loadSchedule } from '../origin/schedule.js';
import { Conditions } from '../intent/conditions.js';
import { DwellIntent } from '../intent/dwell.js';
import { PassageSamples } from '../navigation/comparison.js';
import { warmOwnership } from '../transfer/ownership.js';
import { occupancy } from '../transfer/phases.js';

test('reservations cover estimates, reconcile actual bytes, and hold seats through cancellation', () => {
  let now = 0;
  const meter = new ByteMeter(100, 2, { now: () => now, windowMs: 1000 });
  const a = meter.reserve('a/day', 60);
  const b = meter.reserve('b/day', 20);
  assert.equal(meter.quote(10).reason, 'lanes');
  now = 10;
  meter.progress(a.ticket, 64);
  now = 20;
  meter.progress(b.ticket, 6);
  assert.equal(meter.snapshot().reserved, 84);
  assert.deepEqual(meter.finish(b.ticket), { key: 'b/day', paid: 6, read: 6, released: 14 });
  assert.equal(meter.finish(b.ticket), null);
  assert.equal(meter.quote(31).reason, 'allowance');
  meter.configure(50, 0);
  assert.equal(meter.snapshot().overage, 20);
  meter.finish(a.ticket);
  assert.equal(meter.snapshot().paid, 70);
});

test('body segments return allowance at their own read time plus the window', () => {
  let now = 0;
  const meter = new ByteMeter(100, 2, { now: () => now, windowMs: 30000 });
  const ticket = meter.reserve('slow/day', 90).ticket;
  now = 1000;
  meter.progress(ticket, 40);
  now = 20000;
  meter.progress(ticket, 90);
  // 在途未读部分为 0，已读两段仍在窗口内，整趟继续按 90 占额。
  assert.equal(meter.snapshot().reserved, 90);
  now = 31000;
  // 第一段（1000 时读入）已读满 30 秒出窗；慢请求仍在途。
  assert.equal(meter.snapshot().reserved, 50);
  // 跨窗腾出的额度允许付得起的下一站发出真实请求。
  assert.deepEqual(meter.quote(50), { allowed: true, reason: null });
  assert.equal(meter.quote(51).reason, 'allowance');
  now = 45000;
  const settled = meter.finish(ticket);
  // 第一段费用早已归还；第二段（20000 时读入）仍在窗口内，转入已付。
  assert.deepEqual(settled, { key: 'slow/day', paid: 50, read: 90, released: 40 });
  assert.equal(meter.snapshot().paid, 50);
  assert.equal(meter.snapshot().reserved, 0);
  now = 45001;
  assert.equal(meter.snapshot().available, 50);
  now = 50001;
  assert.equal(meter.snapshot().paid, 0);
  assert.equal(meter.snapshot().available, 100);
  // 生命周期累计费用仍可按站查询，且不受出窗影响。
  assert.equal(meter.snapshot().settled, 90);
  assert.equal(meter.snapshot().byKey['slow/day'], 90);
});

test('cancellation only releases the unread reserve while read segments age out', () => {
  let now = 0;
  const meter = new ByteMeter(100, 1, { now: () => now, windowMs: 30000 });
  const ticket = meter.reserve('halt/day', 80).ticket;
  now = 1000;
  meter.progress(ticket, 30);
  // 在途：已读 30 占额，未读的 50 仍保留，整趟按 80 占额。
  assert.equal(meter.snapshot().reserved, 80);
  now = 5000;
  const settled = meter.finish(ticket);
  // 取消：未读的 50 字节立即释放，已读 30 字节继续占额直到出窗。
  assert.deepEqual(settled, { key: 'halt/day', paid: 30, read: 30, released: 50 });
  assert.equal(meter.snapshot().reserved, 0);
  assert.equal(meter.snapshot().active, 0);
  assert.equal(meter.snapshot().paid, 30);
  assert.equal(meter.snapshot().settled, 30);
  assert.equal(meter.snapshot().available, 70);
  // 没有新请求，余额随旧正文出窗而恢复。
  now = 31001;
  assert.equal(meter.snapshot().paid, 0);
  assert.equal(meter.snapshot().available, 100);
  assert.equal(meter.snapshot().byKey['halt/day'], 30);
});

test('directory estimates are measured UTF-8 bytes, and wrong edition is rejected', async () => {
  const { documents, directory } = await loadSchedule();
  for (const station of directory.list()) {
    const day = directory.select(station.id, 'day');
    const night = directory.select(station.id, 'night');
    const { body } = documents.get(night.key);
    assert.equal(body.length, night.bytes);
    assert.equal(decodeBrief(body, night).calls.length, night.stops);
    assert.throws(() => decodeBrief(body, day), /different issue/);
  }
});

test('retained brief allows repeated consumption up to the exact expiry boundary', () => {
  let now = 0;
  const shelf = new BriefShelf({ capacity: 1, now: () => now });
  const a = { key: 'a/day', revision: '1', ttlMs: 100 };
  const b = { key: 'b/day', revision: '1', ttlMs: 100 };
  shelf.put(a, { ...a, bytes: 10 }, 'a');
  now = 10;
  assert.equal(shelf.consume(a).ageMs, 10);
  assert.equal(shelf.consume(a).ordinal, 2);
  shelf.put(b, { ...b, bytes: 20 }, 'b');
  assert.equal(shelf.snapshot().evicted, 1);
  now = 110;
  assert.equal(shelf.consume(b), null);
  assert.equal(shelf.snapshot().expired, 1);
});

test('obsolete dwell timer cannot fire, and leaving one of two sources preserves the other', () => {
  const timers = [];
  const fired = [];
  let now = 5;
  const dwell = new DwellIntent({
    delay: 100,
    now: () => now,
    schedule(fn, ms) { timers.push({ fn, ms }); return timers.length; },
    clear() {},
    fire: row => fired.push(row.key),
    note() {},
  });
  dwell.enter({ key: 'a/day' }, 'pointer');
  now = 50;
  dwell.enter({ key: 'b/day' }, 'focus');
  dwell.enter({ key: 'b/day' }, 'pointer');
  dwell.leave('b/day', 'pointer');
  timers[0].fn();
  assert.equal(fired.length, 0);
  timers[1].fn();
  assert.deepEqual(fired, ['b/day']);
});

test('simulated and observed background states require both to clear', () => {
  const conditions = new Conditions();
  conditions.background(true);
  conditions.observeBrowser(true, false);
  assert.equal(conditions.snapshot().reason, 'offline');
  conditions.observeBrowser(true, true);
  conditions.background(false);
  assert.equal(conditions.snapshot().reason, 'background');
  conditions.observeBrowser(false, true);
  assert.equal(conditions.snapshot().allowsWarm, true);
});

test('passage cohort rejects cross-profile and cross-revision comparisons', () => {
  const samples = new PassageSamples();
  const base = { key: 'a/day', start: 1, commit: 11, finish: 21, bytes: 100 };
  samples.add({ ...base, mode: 'cold', revision: '1', profile: 'feeder', receipt: 'r.1' });
  samples.add({ ...base, mode: 'reuse', revision: '1', profile: 'local', receipt: 'r.2' });
  samples.add({ ...base, mode: 'cold', revision: '2', profile: 'local', receipt: 'r.3' });
  assert.equal(samples.compare().length, 3);
  assert(samples.compare().every(row => row.gainMs === null));
  samples.add({ ...base, finish: 51, mode: 'cold', revision: '1', profile: 'local', receipt: 'r.4' });
  assert.equal(samples.compare().find(row => row.reuseCount).gainMs, 30);
});

test('ownership does not credit a receipt for a different selected brief', () => {
  const row = { id: 'r.2', purpose: 'warm', key: 'a/day', revision: '1', end: 30, outcome: 'complete', read: 100 };
  const sample = { mode: 'reuse', key: 'b/day', revision: '1', receipt: 'r.2', bytes: 100 };
  const report = warmOwnership([row], { entries: [] }, { rows: [sample], dropped: 0 }, { paid: 100 });
  assert.equal(report.totals.unused, 100);
  assert.equal(report.totals.avoided, 0);
});

test('ownership reconciliation uses lifetime bytes even after the quota window returns them', () => {
  let now = 0;
  const meter = new ByteMeter(200, 2, { now: () => now, windowMs: 30000 });
  const ticket = meter.reserve('a/day', 100).ticket;
  now = 1000;
  meter.progress(ticket, 100);
  meter.finish(ticket);
  assert.equal(meter.snapshot().settled, 100);
  // 出窗后窗口内已付归零，但生命周期累计仍是 100。
  now = 31001;
  assert.equal(meter.snapshot().paid, 0);
  const row = { id: 'r.1', purpose: 'warm', key: 'a/day', revision: '1', end: 5, outcome: 'aborted', read: 100 };
  const report = warmOwnership([row], { entries: [] }, { rows: [], dropped: 0 }, meter.snapshot());
  // 日志里有同一笔 100 字节，对账不应把出窗归还误判成"超出在册记录"。
  assert.equal(report.totals.observedPaid, 100);
  assert.equal(report.unknownPaid, 0);
});

test('occupancy accounts for both ends of adjacent requests without phantom overlap', () => {
  const overlap = occupancy([
    { start: 5, end: 10, purpose: 'warm' },
    { start: 10, end: 12, purpose: 'open' },
    { start: 11, end: 13, purpose: 'warm' },
  ], 14);
  assert.deepEqual(overlap, { peak: 2, warmOnly: 6, openOnly: 1, overlapping: 1, idle: 0, span: 8 });
});
