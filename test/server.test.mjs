import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';

const PROTOCOL = {
  'follow-up': { roles: ['sales'], requiresActiveConsent: true, chunkedDelivery: true },
  'event-review': { roles: ['reviewer'], requiresCase: true, allowedChannels: ['status', 'pos'], maxIntervalMs: 24000, minimumChannels: ['status'], deadlineMs: 120000 },
};

let seq = 0;
function frame(kind, observedAtMs, payload, source = 'log-9') {
  return { source, boot: 'b', seq: ++seq, kind, observedAtMs, payload };
}
function envelope(kind, observedAtMs, receivedAtMs, payload, source) {
  return { deliveryId: `env-${seq + 1}`, receivedAtMs, frame: frame(kind, observedAtMs, payload, source) };
}

async function startServer() {
  const store = createStore({ protocol: PROTOCOL, leaseMs: 5000 });
  const server = createApp(store);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { role = 'system', id = 'tester', body } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-actor-role': role, 'x-actor-id': id },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  return {
    store,
    close: () => new Promise(resolve => server.close(resolve)),
    get: path => call('GET', path),
    post: (path, body, role, id) => call('POST', path, { body, role, id }),
  };
}

test('新试驾记录端到端：授权、撤回、独立取件、续领都走真实操作', async () => {
  const api = await startServer();
  try {
    // 店员登记新试驾会话，顾客授权回访用途查看 pos。
    assert.equal((await api.post('/sessions', { id: 'drive-n1', driver: 'person-c', vehicle: 'car-09' }, 'sales', 'sales-1')).status, 200);
    assert.equal((await api.post('/sessions/drive-n1/consents', { purpose: 'follow-up', channels: ['pos'], atMs: 1000 }, 'customer', 'person-c')).status, 200);

    // 网关补传两个片段，逐条入账。
    const ingested = await api.post('/ingest', {
      envelopes: [
        envelope('buffered-frame', 2000, 3000, { session: 'drive-n1', frame: 's1', channel: 'pos', bytes: 100, range: [2000, 3000] }),
        envelope('buffered-frame', 3500, 4500, { session: 'drive-n1', frame: 's2', channel: 'pos', bytes: 120, range: [3500, 4500] }),
      ],
    }, 'gateway', 'gw-1');
    assert.equal(ingested.body.ingested, 2);

    // 店员登记回访申请，逐段领取并确认 s1；s2 领取后未确认（租约将过期）。
    await api.post('/requests', { id: 'fu-9', purpose: 'follow-up', session: 'drive-n1', range: [0, 10000], channels: ['pos'], atMs: 4000 }, 'sales', 'sales-1');
    const claimS1 = await api.post('/requests/fu-9/claims', { frameId: 's1', atMs: 5000 }, 'sales', 'sales-1');
    assert.equal(claimS1.status, 200);
    const confirmS1 = await api.post(`/claims/${claimS1.body.token}/confirm`, { receivedBytes: 100, atMs: 5500 }, 'sales', 'sales-1');
    assert.equal(confirmS1.body.state, 'confirmed');
    const claimS2 = await api.post('/requests/fu-9/claims', { frameId: 's2', atMs: 5600 }, 'sales', 'sales-1');
    assert.equal(claimS2.status, 200);

    // 顾客撤回 pos 的回访授权：立即约束新的回访交付。
    const withdrawn = await api.post('/sessions/drive-n1/withdrawals', { purpose: 'follow-up', channels: ['pos'], atMs: 6000 }, 'customer', 'person-c');
    assert.deepEqual(withdrawn.body.effective, [{ purpose: 'follow-up', channel: 'pos' }]);
    const blocked = await api.post('/requests/fu-9/claims', { frameId: 's2', atMs: 11000 }, 'sales', 'sales-1');
    assert.equal(blocked.status, 422);
    assert.equal(blocked.body.error.code, 'NOT_DELIVERABLE');

    // 门店查三桶：s1 已确认，s2 传输未确认，无可继续给出的资料，等待重开有据。
    const status = await api.get('/requests/fu-9/status?atMs=11000');
    assert.deepEqual(status.body.confirmed.map(c => c.frameId), ['s1']);
    assert.deepEqual(status.body.unconfirmed.map(u => [u.frameId, u.sentBytes]), [['s2', 120]]);
    assert.equal(status.body.stillAllowed.length, 0);
    assert.equal(status.body.waitingReopen.reason, 'purpose-consent-withdrawn');

    // 续领：字节数不符不能补确认，未确认投递转为仅可核对。
    const resumed = await api.post('/requests/fu-9/resume', { lastKnownBytes: 999, atMs: 11500 }, 'sales', 'sales-1');
    assert.deepEqual(resumed.body.stillUncertain, [{ frameId: 's2', disposition: 'audit-only' }]);

    // 设备尚未回报停止的区间明示；回执到达后闭合。
    const pending = await api.get('/sessions/drive-n1/pending-stop');
    assert.deepEqual(pending.body.intervals, [{ purpose: 'follow-up', channel: 'pos', withdrawnAtMs: 6000, stoppedAtMs: null, pending: true }]);
    await api.post('/ingest', {
      envelopes: [envelope('profile-applied', 8000, 8000, { session: 'drive-n1', profile: 'status-only', channels: ['status'] })],
    }, 'gateway', 'gw-1');
    const closed = await api.get('/sessions/drive-n1/pending-stop');
    assert.equal(closed.body.intervals[0].stoppedAtMs, 8000);

    // 复核人员凭工单独立取件：同一片段 s2 服务第二份申请，凭据各自独立。
    await api.post('/requests', { id: 'case-9', purpose: 'event-review', session: 'drive-n1', range: [1500, 4600], channels: ['status', 'pos'], caseId: 'case-9', atMs: 12000 }, 'reviewer', 'reviewer-1');
    const claimCase = await api.post('/requests/case-9/claims', { frameId: 's2', atMs: 12100 }, 'reviewer', 'reviewer-1');
    assert.equal(claimCase.status, 200);
    const confirmCase = await api.post(`/claims/${claimCase.body.token}/confirm`, { receivedBytes: 120, atMs: 12200 }, 'reviewer', 'reviewer-1');
    assert.equal(confirmCase.body.state, 'confirmed');

    // 回访的凭据不能拿去确认复核的投递：它只指向自己的 (申请, 片段)，字节不符即失败。
    const borrowed = await api.post(`/claims/${claimS2.body.token}/confirm`, { receivedBytes: 999, atMs: 12300 }, 'sales', 'sales-1');
    assert.equal(borrowed.status, 422);
    assert.equal(borrowed.body.error.code, 'ATTEST_MISMATCH');

    // 每份资料可核对：来自哪个设备区间、交给哪一方、投递不明的处置状态。
    const provenance = await api.get('/segments/s2/provenance');
    const byRequest = Object.fromEntries(provenance.body.deliveries.map(d => [d.request, d]));
    assert.deepEqual(provenance.body.observedRange, [3500, 4500]);
    assert.equal(provenance.body.device, 'log-9');
    assert.equal(byRequest['fu-9'].state, 'uncertain');
    assert.equal(byRequest['fu-9'].disposition, 'audit-only');
    assert.equal(byRequest['case-9'].state, 'confirmed');

    // 审计日志只读：没有补记入口。
    assert.equal((await api.post('/audit', {}, 'system')).status, 404);
    const audit = await api.get('/audit');
    assert.ok(audit.body.entries.some(e => e.action === 'consent.withdrawn'));
    assert.ok(audit.body.entries.some(e => e.action === 'delivery.confirmed'));
  } finally {
    await api.close();
  }
});

test('角色越权被拒', async () => {
  const api = await startServer();
  try {
    await api.post('/sessions', { id: 'drive-n2', driver: 'person-d', vehicle: 'car-10' }, 'sales', 'sales-1');
    const wrongRole = await api.post('/sessions/drive-n2/consents', { purpose: 'follow-up', channels: ['pos'], atMs: 100 }, 'sales', 'sales-1');
    assert.equal(wrongRole.status, 403);
    const noConsent = await api.post('/requests', { id: 'fu-x', purpose: 'follow-up', session: 'drive-n2', range: [0, 100], channels: ['pos'], atMs: 200 }, 'sales', 'sales-1');
    assert.equal(noConsent.status, 422);
    assert.equal(noConsent.body.error.code, 'CONSENT_REQUIRED');
  } finally {
    await api.close();
  }
});
