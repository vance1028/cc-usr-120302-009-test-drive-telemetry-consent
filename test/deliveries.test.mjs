import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../src/store.mjs';
import { giveConsent, withdrawConsent } from '../src/consent.mjs';
import { ingestBufferedFrame, ingestEvictionNotice } from '../src/segments.mjs';
import { registerRequest } from '../src/requests.mjs';
import { claimSegment, confirmClaim, resumeRequest } from '../src/deliveries.mjs';

const PROTOCOL = {
  'follow-up': { roles: ['sales'], requiresActiveConsent: true, chunkedDelivery: true },
  'event-review': { roles: ['reviewer'], requiresCase: true, allowedChannels: ['status', 'pos'], maxIntervalMs: 24000, minimumChannels: ['status'], deadlineMs: 120000 },
};
const SALES = { id: 'sales-1', role: 'sales' };
const REVIEWER = { id: 'reviewer-1', role: 'reviewer' };

let seq = 0;
function makeStore() {
  return createStore({ protocol: PROTOCOL, sessions: { s1: { driver: 'p1', vehicle: 'v1', scheduled: [0, 100000] } }, leaseMs: 5000 });
}
function addSegment(store, { frame, channel = 'pos', range = [2000, 3000], bytes = 100 }) {
  return ingestBufferedFrame(store, {
    deliveryId: `d-${frame}-${++seq}`, receivedAtMs: range[1],
    frame: { source: 'log-1', boot: 'b', seq, kind: 'buffered-frame', observedAtMs: range[0], payload: { session: 's1', frame, channel, bytes, range } },
  });
}
function readyFollowUp(store, { requestId = 'fu1', atMs = 1000 } = {}) {
  giveConsent(store, { session: 's1', purpose: 'follow-up', channels: ['pos'], atMs: 500, actor: 'p1' });
  registerRequest(store, { id: requestId, purpose: 'follow-up', session: 's1', range: [0, 10000], channels: ['pos'], atMs }, SALES);
  return requestId;
}

test('租约内确认：领取-确认完成一次交付', () => {
  const store = makeStore();
  readyFollowUp(store);
  addSegment(store, { frame: 'f1' });
  const claim = claimSegment(store, { requestId: 'fu1', frameId: 'f1', atMs: 1000, actor: SALES });
  assert.equal(claim.leaseExpiresAtMs, 6000);
  const delivery = confirmClaim(store, { token: claim.token, receivedBytes: 100, atMs: 5500, actor: SALES });
  assert.equal(delivery.state, 'confirmed');
  assert.deepEqual(delivery.attempts[0].receipt, { atMs: 5500, bytes: 100 });
});

test('租约过期记为交付不明；授权仍有效时可重领，确认后历史尝试保留', () => {
  const store = makeStore();
  readyFollowUp(store);
  addSegment(store, { frame: 'f1' });
  claimSegment(store, { requestId: 'fu1', frameId: 'f1', atMs: 1000, actor: SALES });
  const again = claimSegment(store, { requestId: 'fu1', frameId: 'f1', atMs: 7000, actor: SALES });
  const delivery = confirmClaim(store, { token: again.token, receivedBytes: 100, atMs: 7500, actor: SALES });
  assert.equal(delivery.state, 'confirmed');
  assert.equal(delivery.disposition, 'fulfilled-by-redelivery');
  assert.equal(delivery.attempts.length, 2);
  assert.equal(delivery.attempts[0].outcome, 'uncertain');
});

test('迟到核对：字节吻合补确认，不符则维持交付不明', () => {
  const store = makeStore();
  readyFollowUp(store);
  addSegment(store, { frame: 'f1' });
  const claim = claimSegment(store, { requestId: 'fu1', frameId: 'f1', atMs: 1000, actor: SALES });
  const late = confirmClaim(store, { token: claim.token, receivedBytes: 100, atMs: 7000, actor: SALES });
  assert.equal(late.state, 'confirmed-late');
  assert.equal(late.attempts[0].receipt.attested, true);

  const store2 = makeStore();
  readyFollowUp(store2);
  addSegment(store2, { frame: 'f1' });
  const claim2 = claimSegment(store2, { requestId: 'fu1', frameId: 'f1', atMs: 1000, actor: SALES });
  assert.throws(
    () => confirmClaim(store2, { token: claim2.token, receivedBytes: 99, atMs: 7000, actor: SALES }),
    error => error.code === 'ATTEST_MISMATCH',
  );
});

test('撤回后不能重领，未确认投递经续领转为仅可核对', () => {
  const store = makeStore();
  readyFollowUp(store);
  addSegment(store, { frame: 'f1' });
  claimSegment(store, { requestId: 'fu1', frameId: 'f1', atMs: 1000, actor: SALES });
  withdrawConsent(store, { session: 's1', purpose: 'follow-up', channels: ['pos'], atMs: 2000, actor: 'p1' });
  const result = resumeRequest(store, { requestId: 'fu1', lastKnownBytes: null, atMs: 7000, actor: 'sales-1' });
  assert.deepEqual(result.stillUncertain, [{ frameId: 'f1', disposition: 'audit-only' }]);
  assert.throws(
    () => claimSegment(store, { requestId: 'fu1', frameId: 'f1', atMs: 7100, actor: SALES }),
    error => error.code === 'NOT_DELIVERABLE',
  );
});

test('交付凭据绑定申请与用途，不能互相借用', () => {
  const store = makeStore();
  readyFollowUp(store);
  addSegment(store, { frame: 'f1' });
  registerRequest(store, { id: 'case1', purpose: 'event-review', session: 's1', range: [1000, 4000], channels: ['status', 'pos'], caseId: 'case1', atMs: 800 }, REVIEWER);
  const tokenA = claimSegment(store, { requestId: 'fu1', frameId: 'f1', atMs: 1000, actor: SALES }).token;
  const tokenB = claimSegment(store, { requestId: 'case1', frameId: 'f1', atMs: 1000, actor: REVIEWER }).token;
  assert.notEqual(tokenA, tokenB);

  // 用回访的凭据只能确认回访自己的投递，复核的投递不受影响。
  const confirmed = confirmClaim(store, { token: tokenA, receivedBytes: 100, atMs: 1500, actor: SALES });
  assert.equal(confirmed.request, 'fu1');
  const review = store.deliveries.get([...store.deliveries.keys()].find(k => k.startsWith('case1|')));
  assert.equal(review.state, 'claimed');
  assert.equal(review.attempts.length, 1);

  assert.throws(
    () => confirmClaim(store, { token: 'cr-999', receivedBytes: 100, atMs: 1500, actor: REVIEWER }),
    error => error.code === 'CREDENTIAL_UNKNOWN',
  );
});

test('缓存淘汰的片段登记为不可交付', () => {
  const store = makeStore();
  readyFollowUp(store);
  ingestEvictionNotice(store, {
    deliveryId: 'ev-1', receivedAtMs: 9000,
    frame: { source: 'log-1', boot: 'b', seq: ++seq, kind: 'cache-evicted', observedAtMs: 2500, payload: { session: 's1', frame: 'f9', channel: 'pos', range: [2000, 3000], bytes: 100 } },
  });
  assert.throws(
    () => claimSegment(store, { requestId: 'fu1', frameId: 'f9', atMs: 9100, actor: SALES }),
    error => error.code === 'NOT_DELIVERABLE' && /淘汰/.test(error.message),
  );
});

test('重复确认与进行中的重复领取被拒', () => {
  const store = makeStore();
  readyFollowUp(store);
  addSegment(store, { frame: 'f1' });
  const claim = claimSegment(store, { requestId: 'fu1', frameId: 'f1', atMs: 1000, actor: SALES });
  assert.throws(
    () => claimSegment(store, { requestId: 'fu1', frameId: 'f1', atMs: 2000, actor: SALES }),
    error => error.code === 'CLAIM_IN_PROGRESS',
  );
  confirmClaim(store, { token: claim.token, receivedBytes: 100, atMs: 3000, actor: SALES });
  assert.throws(
    () => confirmClaim(store, { token: claim.token, receivedBytes: 100, atMs: 3100, actor: SALES }),
    error => error.code === 'CREDENTIAL_UNKNOWN',
  );
  assert.throws(
    () => claimSegment(store, { requestId: 'fu1', frameId: 'f1', atMs: 3200, actor: SALES }),
    error => error.code === 'ALREADY_CONFIRMED',
  );
});
