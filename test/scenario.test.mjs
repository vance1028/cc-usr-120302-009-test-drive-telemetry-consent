import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readCapture } from '../tools/read-capture.mjs';
import { createStore } from '../src/store.mjs';
import { giveConsent } from '../src/consent.mjs';
import { registerRequest } from '../src/requests.mjs';
import { ingestEnvelope } from '../src/ingest.mjs';
import { claimSegment, confirmClaim } from '../src/deliveries.mjs';
import { requestStatus, segmentProvenance } from '../src/status.mjs';
import { pendingStopIntervals } from '../src/profiles.mjs';

const profiles = JSON.parse(readFileSync(new URL('../fixtures/profiles.json', import.meta.url), 'utf8'));
const envelopes = readCapture(new URL('../fixtures/capture.ndjson', import.meta.url));

// 每个用例独立建仓：按接收时刻逐条入账；授权（11000）生效后、
// 首条历史投递（48000）到达前，店员在 46000 登记回访申请 follow-5。
function loadStore({ until = Infinity } = {}) {
  const store = createStore({
    protocol: profiles.permissions,
    terminals: { [profiles.terminal.id]: profiles.terminal },
    sessions: profiles.sessions,
  });
  const results = [];
  let registered = false;
  for (const envelope of envelopes) {
    if (envelope.receivedAtMs > until) break;
    if (!registered && envelope.receivedAtMs > 46000) {
      registerRequest(store, {
        id: 'follow-5', purpose: 'follow-up', session: 'drive-a',
        range: [10000, 106000], channels: ['pos', 'cabin'], atMs: 46000,
      }, { id: 'sales-1', role: 'sales' });
      registered = true;
    }
    results.push({ envelope, result: ingestEnvelope(store, envelope) });
  }
  return { store, results };
}

test('上传片段保留采集会话、通道、原观察区间和终端状态', () => {
  const { store } = loadStore();
  const z4 = segmentProvenance(store, 'z4');
  assert.equal(z4.session, 'drive-a');
  assert.equal(z4.channel, 'status');
  assert.deepEqual(z4.observedRange, [39000, 42000]);
  assert.equal(z4.terminalState, 'sealed');
  assert.equal(z4.device, 'log-04');
  assert.deepEqual(z4.envelopes.map(e => e.deliveryId), ['d03']);
});

test('重传只更换投递封装，原帧按帧标识去重', () => {
  const { store, results } = loadStore();
  const retry = results.find(r => r.envelope.deliveryId === 'retry-d01');
  assert.equal(retry.result.duplicate, true);
  assert.equal(store.profileReceipts.length, 2);
});

test('撤回登记后立即约束服务端新的回访交付', () => {
  const { store } = loadStore();
  assert.throws(
    () => claimSegment(store, { requestId: 'follow-5', frameId: 'z5', atMs: 50001, actor: { id: 'sales-1', role: 'sales' } }),
    error => error.code === 'NOT_DELIVERABLE' && /撤回/.test(error.message),
  );
});

test('撤回后采集的片段永不交付该用途，即使日后重新授权', () => {
  const { store } = loadStore();
  giveConsent(store, { session: 'drive-a', purpose: 'follow-up', channels: ['pos', 'cabin'], atMs: 200000, actor: 'person-a' });
  assert.throws(
    () => claimSegment(store, { requestId: 'follow-5', frameId: 'z6', atMs: 200001, actor: { id: 'sales-1', role: 'sales' } }),
    error => error.code === 'NOT_DELIVERABLE' && /撤回后采集/.test(error.message),
  );
});

test('设备尚未回报停止的区间明示，回执到达后闭合', () => {
  const before = loadStore({ until: 92500 }).store;
  const pending = pendingStopIntervals(before, 'drive-a');
  assert.deepEqual(pending.map(p => [p.channel, p.withdrawnAtMs, p.stoppedAtMs, p.pending]), [
    ['pos', 50000, null, true],
    ['cabin', 50000, null, true],
  ]);
  const after = loadStore().store;
  for (const p of pendingStopIntervals(after, 'drive-a')) {
    assert.equal(p.stoppedAtMs, 83000);
    assert.equal(p.pending, false);
  }
});

test('撤回后采集的片段带标记，仅保留不交付', () => {
  const { store } = loadStore();
  const z6 = segmentProvenance(store, 'z6');
  assert.ok(z6.flags.some(f => f.type === 'collected-after-withdrawal' && f.withdrawnAtMs === 50000));
  assert.ok(z6.flags.some(f => f.type === 'during-pending-stop' && f.from === 50000 && f.to === 83000));
  assert.equal(z6.deliveries.length, 0);
});

test('续领：字节吻合的未确认投递被补确认，三桶与等待重开依据可查', () => {
  const { store } = loadStore();
  const status = requestStatus(store, 'follow-5', 96000);
  assert.deepEqual(status.confirmed.map(c => [c.frameId, c.confirmedLate, c.bytes]), [['z5', true, 120]]);
  assert.equal(status.unconfirmed.length, 0);
  assert.equal(status.stillAllowed.length, 0);
  assert.deepEqual(status.blocked.map(b => [b.frameId, b.reason]), [['z6', 'consent-not-active']]);
  assert.equal(status.waitingReopen.reason, 'purpose-consent-withdrawn');
  assert.equal(status.waitingReopen.since, 50000);
});

test('复核人员独立取件：同一片段服务两份申请，凭据各自独立', () => {
  const { store } = loadStore();
  const reviewer = { id: 'reviewer-1', role: 'reviewer' };
  const z4 = claimSegment(store, { requestId: 'x94', frameId: 'z4', atMs: 95000, actor: reviewer });
  confirmClaim(store, { token: z4.token, receivedBytes: 420, atMs: 95100, actor: reviewer });
  const z5 = claimSegment(store, { requestId: 'x94', frameId: 'z5', atMs: 95200, actor: reviewer });
  confirmClaim(store, { token: z5.token, receivedBytes: 300, atMs: 95300, actor: reviewer });

  const status = requestStatus(store, 'x94', 96000);
  assert.deepEqual(status.confirmed.map(c => c.frameId).sort(), ['z4', 'z5']);
  assert.deepEqual(status.coverage[0].gaps, [[36000, 39000], [42000, 54000]]);
  assert.ok(status.awaitingUploads);
  assert.equal(status.waitingReopen, null);
  assert.deepEqual(status.retainedRecords.map(r => r.frameId).sort(), ['z4', 'z5']);

  const provenance = segmentProvenance(store, 'z5');
  const byRequest = Object.fromEntries(provenance.deliveries.map(d => [d.request, d.state]));
  assert.equal(byRequest['follow-5'], 'confirmed-late');
  assert.equal(byRequest['x94'], 'confirmed');
});

test('复核领取工单许可外的通道被拦', () => {
  const { store } = loadStore();
  assert.throws(
    () => claimSegment(store, { requestId: 'x94', frameId: 'z6', atMs: 96000, actor: { id: 'reviewer-1', role: 'reviewer' } }),
    error => error.code === 'NOT_DELIVERABLE' && /工单与仓库规约/.test(error.message),
  );
});

test('工单登记与交付受仓库规约约束（通道、区间上限、必需通道、截止时间）', () => {
  const { store } = loadStore();
  const reviewer = { id: 'reviewer-1', role: 'reviewer' };
  assert.throws(
    () => registerRequest(store, { id: 'c1', purpose: 'event-review', session: 'drive-a', range: [0, 1000], channels: ['status', 'cabin'], caseId: 'c1', atMs: 96000 }, reviewer),
    error => error.code === 'CHANNEL_OUT_OF_PROTOCOL',
  );
  assert.throws(
    () => registerRequest(store, { id: 'c2', purpose: 'event-review', session: 'drive-a', range: [0, 30000], channels: ['status', 'pos'], caseId: 'c2', atMs: 96000 }, reviewer),
    error => error.code === 'RANGE_OUT_OF_PROTOCOL',
  );
  assert.throws(
    () => registerRequest(store, { id: 'c3', purpose: 'event-review', session: 'drive-a', range: [0, 1000], channels: ['pos'], caseId: 'c3', atMs: 96000 }, reviewer),
    error => error.code === 'MIN_CHANNELS_MISSING',
  );
  assert.throws(
    () => claimSegment(store, { requestId: 'x94', frameId: 'z4', atMs: 166000, actor: reviewer }),
    error => error.code === 'NOT_DELIVERABLE' && /截止/.test(error.message),
  );
});

test('审计日志由真实状态迁移产生，关键动作齐全', () => {
  const { store } = loadStore();
  const actions = new Set(store.audit.map(entry => entry.action));
  for (const expected of [
    'consent.given', 'consent.withdrawn', 'config.receipt', 'segment.ingested',
    'request.registered', 'delivery.recorded', 'delivery.confirmed-late', 'request.resumed',
  ]) {
    assert.ok(actions.has(expected), `缺少审计动作 ${expected}`);
  }
  const resumed = store.audit.find(entry => entry.action === 'request.resumed');
  assert.equal(resumed.atMs, 90000);
});
