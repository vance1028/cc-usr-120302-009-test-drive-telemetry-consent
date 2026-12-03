import test from 'node:test';
import assert from 'node:assert/strict';
import { VehicleSimulator } from '../src/vehicle/simulator.mjs';
import { createStore } from '../src/store.mjs';
import { giveConsent, withdrawConsent } from '../src/consent.mjs';
import { ingestAll } from '../src/ingest.mjs';
import { pendingStopIntervals } from '../src/profiles.mjs';
import { claimSegment } from '../src/deliveries.mjs';
import { registerRequest } from '../src/requests.mjs';

const PROTOCOL = {
  'follow-up': { roles: ['sales'], requiresActiveConsent: true, chunkedDelivery: true },
};

test('配置生效开始采样，未配置通道的采样被丢弃', () => {
  const sim = new VehicleSimulator({ terminalId: 'log-1', session: 's1', bufferBytes: 1400 });
  assert.deepEqual(sim.sample({ channel: 'pos', range: [0, 100], bytes: 10, atMs: 10 }), []);
  const receipts = sim.applyConfig({ profile: 'extended', channels: ['status', 'pos'], atMs: 1000 });
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].frame.kind, 'profile-applied');
  const frames = sim.sample({ channel: 'pos', range: [2000, 2100], bytes: 10, atMs: 2000 });
  assert.equal(frames.length, 1);
  assert.equal(frames[0].frame.kind, 'buffered-frame');
});

test('断开期间片段入有限缓存，超限淘汰最旧，重连逐条补传并附淘汰通知', () => {
  const sim = new VehicleSimulator({ terminalId: 'log-1', session: 's1', bufferBytes: 1400 });
  sim.applyConfig({ profile: 'extended', channels: ['status', 'pos', 'cabin'], atMs: 1000 });
  sim.disconnect();
  sim.sample({ channel: 'status', range: [2000, 2600], bytes: 420, atMs: 2000, frameId: 's1' });
  sim.sample({ channel: 'pos', range: [2100, 2500], bytes: 300, atMs: 2100, frameId: 'p1' });
  sim.sample({ channel: 'cabin', range: [3000, 3800], bytes: 540, atMs: 3000, frameId: 'c1' });
  sim.sample({ channel: 'cabin', range: [4000, 4600], bytes: 800, atMs: 4000, frameId: 'c2' });
  const flushed = sim.reconnect(9000);
  assert.deepEqual(flushed.map(e => [e.frame.kind, e.frame.payload.frame]), [
    ['buffered-frame', 'c1'],
    ['buffered-frame', 'c2'],
    ['cache-evicted', 's1'],
    ['cache-evicted', 'p1'],
  ]);
  assert.ok(flushed.every(e => e.receivedAtMs === 9000));
});

test('通道采样实际停止的时刻以本地应用配置为准', () => {
  const sim = new VehicleSimulator({ terminalId: 'log-1', session: 's1', bufferBytes: 1400 });
  sim.applyConfig({ profile: 'extended', channels: ['status', 'pos', 'cabin'], atMs: 1000 });
  sim.disconnect();
  // 离线期间 pos/cabin 仍在采样；受限配置到达车端时才真正停止。
  sim.sample({ channel: 'cabin', range: [5000, 5800], bytes: 100, atMs: 5000, frameId: 'c1' });
  const receipts = sim.applyConfig({ profile: 'status-only', channels: ['status'], atMs: 83000 });
  assert.equal(receipts.length, 0); // 离线，回执积压
  assert.deepEqual(sim.stopReport(), { pos: 83000, cabin: 83000 });
  const flushed = sim.reconnect(90000);
  assert.equal(flushed[0].frame.kind, 'profile-applied');
  assert.equal(flushed[0].frame.observedAtMs, 83000);
});

test('模拟输出入账后：淘汰片段不可交付，撤回停止区间按回执闭合', () => {
  const sim = new VehicleSimulator({ terminalId: 'log-1', session: 's1', bufferBytes: 1400 });
  const envelopes = [];
  envelopes.push(...sim.applyConfig({ profile: 'extended', channels: ['status', 'pos', 'cabin'], atMs: 1000 }));
  sim.disconnect();
  envelopes.push(...sim.sample({ channel: 'pos', range: [2000, 2500], bytes: 900, atMs: 2000, frameId: 'p1' }));
  envelopes.push(...sim.sample({ channel: 'pos', range: [3000, 3500], bytes: 900, atMs: 3000, frameId: 'p2' }));
  envelopes.push(...sim.reconnect(9000));
  envelopes.push(...sim.applyConfig({ profile: 'status-only', channels: ['status'], atMs: 9500 }));

  const store = createStore({ protocol: PROTOCOL, sessions: { s1: { driver: 'p1', vehicle: 'v1', scheduled: [0, 100000] } } });
  giveConsent(store, { session: 's1', purpose: 'follow-up', channels: ['pos'], atMs: 500, actor: 'p1' });
  withdrawConsent(store, { session: 's1', purpose: 'follow-up', channels: ['pos'], atMs: 5000, actor: 'p1' });
  ingestAll(store, envelopes);

  const intervals = pendingStopIntervals(store, 's1');
  assert.deepEqual(intervals, [{ purpose: 'follow-up', channel: 'pos', withdrawnAtMs: 5000, stoppedAtMs: 9500, pending: false }]);

  registerRequest(store, { id: 'fu1', purpose: 'follow-up', session: 's1', range: [0, 10000], channels: ['pos'], atMs: 600 }, { id: 'sales-1', role: 'sales' });
  assert.throws(
    () => claimSegment(store, { requestId: 'fu1', frameId: 'p1', atMs: 4000, actor: { id: 'sales-1', role: 'sales' } }),
    error => error.code === 'NOT_DELIVERABLE' && /淘汰/.test(error.message),
  );
});
