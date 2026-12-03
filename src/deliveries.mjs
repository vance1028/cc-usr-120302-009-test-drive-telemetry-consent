// 逐次证据交付：每个 (申请, 片段) 一条交付事实，可多次尝试（attempts）。
// 交付凭据绑定 (申请, 片段, 用途)，不同用途之间不能互相借用。
// 状态机：claimed -> confirmed（租约内确认）
//         claimed -> uncertain（租约过期未确认 / 网关补报的历史未确认投递）
//         uncertain -> confirmed-late（续领时字节吻合的迟到核对）
// 用途失效后，未确认的投递只能核对（audit-only），不能重发已失效通道。

import { audit, fail } from './store.mjs';
import { intersect } from './interval.mjs';
import { consentWindowCovering, isConsentedAt } from './consent.mjs';
import { requireSegmentByFrameId } from './segments.mjs';
import { requireRequest } from './requests.mjs';

export const REASONS = {
  'segment-evicted': '片段已在车端缓存中淘汰，无法交付',
  'consent-not-active': '该用途授权已撤回或尚未生效，不能发起新的交付',
  'observed-outside-consent-window': '片段观察区间不在任何授权窗口内（撤回后采集），不得交付该用途',
  'case-deadline-passed': '工单处理截止时间已过',
  'channel-not-in-case': '通道不在工单与仓库规约许可范围内',
  'outside-case-range': '片段观察区间与工单区间不相交',
};

// 当前时刻该申请能否交付该片段；可交付时给出（可能被工单区间裁剪后的）交付区间。
export function deliverableAt(store, request, segment, atMs) {
  const perm = store.protocol[request.purpose] ?? {};
  if (segment.terminalState === 'cache-evicted') return { ok: false, reason: 'segment-evicted' };
  if (perm.requiresActiveConsent) {
    if (!isConsentedAt(store, request.session, request.purpose, segment.channel, atMs)) {
      return { ok: false, reason: 'consent-not-active' };
    }
    if (!consentWindowCovering(store, request.session, request.purpose, segment.channel, segment.range)) {
      return { ok: false, reason: 'observed-outside-consent-window' };
    }
  }
  if (perm.requiresCase) {
    if (request.deadlineMs !== null && atMs > request.deadlineMs) return { ok: false, reason: 'case-deadline-passed' };
    const allowed = perm.allowedChannels ?? null;
    if (!request.channels.includes(segment.channel) || (allowed && !allowed.includes(segment.channel))) {
      return { ok: false, reason: 'channel-not-in-case' };
    }
    const clip = intersect(segment.range, request.range);
    if (!clip) return { ok: false, reason: 'outside-case-range' };
    return { ok: true, deliverableRange: clip };
  }
  return { ok: true, deliverableRange: segment.range };
}

export function expireLeases(store, atMs) {
  for (const delivery of store.deliveries.values()) {
    for (const attempt of delivery.attempts) {
      if (attempt.outcome === 'claimed' && attempt.leaseExpiresAtMs !== null && attempt.leaseExpiresAtMs < atMs) {
        attempt.outcome = 'uncertain';
        delivery.state = 'uncertain';
        audit(store, atMs, 'system', 'delivery.uncertain', `request:${delivery.request}`,
          { frameId: delivery.frameId, token: attempt.token, reason: 'lease-expired' });
      }
    }
  }
}

export function claimSegment(store, { requestId, frameId, atMs, actor }) {
  expireLeases(store, atMs);
  const request = requireRequest(store, requestId);
  const perm = store.protocol[request.purpose] ?? {};
  if (request.state !== 'open') throw fail('REQUEST_CLOSED', `申请 ${requestId} 已关闭`);
  if (!(perm.roles ?? []).includes(actor.role)) {
    throw fail('ROLE_FORBIDDEN', `角色 ${actor.role} 不能领取用途 ${request.purpose} 的资料`);
  }
  const segment = requireSegmentByFrameId(store, frameId);
  if (segment.session !== request.session) throw fail('SESSION_MISMATCH', `片段 ${frameId} 不属于申请会话 ${request.session}`);
  const verdict = deliverableAt(store, request, segment, atMs);
  if (!verdict.ok) throw fail('NOT_DELIVERABLE', REASONS[verdict.reason] ?? verdict.reason);

  const key = `${requestId}|${segment.key}`;
  let delivery = store.deliveries.get(key);
  if (delivery) {
    if (delivery.state === 'claimed') throw fail('CLAIM_IN_PROGRESS', '该片段已有进行中的领取，请先确认或等待租约过期');
    if (delivery.state === 'confirmed' || delivery.state === 'confirmed-late') {
      throw fail('ALREADY_CONFIRMED', '该片段已确认接收，无需重复领取');
    }
    // uncertain：同一申请在授权仍有效时允许重新领取，历史未确认尝试保留在 attempts 中。
  } else {
    delivery = {
      key, request: requestId, frameKey: segment.key, frameId,
      channel: segment.channel, purpose: request.purpose,
      attempts: [], state: 'claimed', disposition: null,
    };
    store.deliveries.set(key, delivery);
  }
  const token = `cr-${++store.credentialSeq}`;
  const attempt = {
    token,
    sentAtMs: atMs,
    sentBytes: segment.bytes,
    leaseExpiresAtMs: atMs + store.leaseMs,
    outcome: 'claimed',
    receipt: null,
  };
  delivery.attempts.push(attempt);
  delivery.state = 'claimed';
  store.credentials.set(token, {
    token, request: requestId, frameKey: segment.key, purpose: request.purpose,
    issuedAtMs: atMs, expiresAtMs: attempt.leaseExpiresAtMs,
  });
  audit(store, atMs, actor.id ?? actor.role, 'delivery.claimed', `request:${requestId}`,
    { frameId, channel: segment.channel, deliverableRange: verdict.deliverableRange, leaseExpiresAtMs: attempt.leaseExpiresAtMs });
  return {
    token,
    frameId,
    deliverableRange: verdict.deliverableRange,
    bytes: segment.bytes,
    leaseExpiresAtMs: attempt.leaseExpiresAtMs,
  };
}

export function confirmClaim(store, { token, receivedBytes, atMs, actor }) {
  expireLeases(store, atMs);
  const credential = store.credentials.get(token);
  if (!credential) throw fail('CREDENTIAL_UNKNOWN', '交付凭据不存在或已回收，不能用它确认任何投递');
  const delivery = store.deliveries.get(`${credential.request}|${credential.frameKey}`);
  const request = store.requests.get(credential.request);
  const perm = store.protocol[request.purpose] ?? {};
  if (actor.role !== 'system' && !(perm.roles ?? []).includes(actor.role)) {
    throw fail('ROLE_FORBIDDEN', `角色 ${actor.role} 不能确认用途 ${request.purpose} 的投递`);
  }
  const attempt = delivery.attempts.find(a => a.token === token);
  if (attempt.outcome === 'confirmed') throw fail('ALREADY_CONFIRMED', '该次投递已确认，不能重复确认');

  if (attempt.outcome === 'claimed') {
    // 租约仍有效：正常确认。
    attempt.outcome = 'confirmed';
    attempt.receipt = { atMs, bytes: receivedBytes };
    delivery.state = 'confirmed';
    if (delivery.attempts.some(a => a.outcome === 'uncertain')) delivery.disposition = 'fulfilled-by-redelivery';
    store.credentials.delete(token);
    audit(store, atMs, actor.id ?? actor.role, 'delivery.confirmed', `request:${credential.request}`,
      { frameId: delivery.frameId, bytes: receivedBytes });
    return viewDelivery(delivery);
  }

  // 租约已过期（uncertain）：只接受字节数与已发字节吻合的迟到核对，记为补确认事实。
  if (receivedBytes === attempt.sentBytes) {
    attempt.receipt = { atMs, bytes: receivedBytes, attested: true };
    delivery.state = 'confirmed-late';
    store.credentials.delete(token);
    audit(store, atMs, actor.id ?? actor.role, 'delivery.confirmed-late', `request:${credential.request}`,
      { frameId: delivery.frameId, bytes: receivedBytes });
    return viewDelivery(delivery);
  }
  throw fail('ATTEST_MISMATCH', '补确认字节数与已发字节不符，维持交付不明状态');
}

// 续领：先结算过期租约，再按 lastKnownBytes 核对未确认投递，
// 仍处交付不明且用途已失效的投递转为仅可核对（audit-only），不得重发。
export function resumeRequest(store, { requestId, lastKnownBytes = null, atMs, actor }) {
  expireLeases(store, atMs);
  const request = requireRequest(store, requestId);
  const confirmedLate = [];
  const stillUncertain = [];
  for (const delivery of store.deliveries.values()) {
    if (delivery.request !== requestId) continue;
    for (const attempt of delivery.attempts) {
      if (attempt.outcome === 'uncertain' && !attempt.receipt
          && lastKnownBytes !== null && attempt.sentBytes === lastKnownBytes) {
        attempt.receipt = { atMs, bytes: lastKnownBytes, attested: true };
        delivery.state = 'confirmed-late';
        confirmedLate.push(delivery.frameId);
        audit(store, atMs, actor, 'delivery.confirmed-late', `request:${requestId}`,
          { frameId: delivery.frameId, bytes: lastKnownBytes, evidence: 'resume-attestation' });
      }
    }
    if (delivery.state === 'uncertain') {
      const segment = store.segments.get(delivery.frameKey);
      const verdict = deliverableAt(store, request, segment, atMs);
      if (!verdict.ok) {
        delivery.disposition = 'audit-only';
        audit(store, atMs, actor, 'delivery.disposition', `request:${requestId}`,
          { frameId: delivery.frameId, disposition: 'audit-only', reason: verdict.reason });
      }
      stillUncertain.push({ frameId: delivery.frameId, disposition: delivery.disposition ?? 'pending-resolution' });
    }
  }
  audit(store, atMs, actor, 'request.resumed', `request:${requestId}`, { lastKnownBytes });
  return { confirmedLate, stillUncertain };
}

// 网关补报的历史投递事实（old-delivery）：receipt 为 null 即传输未确认。
export function recordOldDelivery(store, envelope) {
  const p = envelope.frame.payload;
  const request = requireRequest(store, p.request);
  const segment = requireSegmentByFrameId(store, p.frame);
  const key = `${p.request}|${segment.key}`;
  let delivery = store.deliveries.get(key);
  if (!delivery) {
    delivery = {
      key, request: p.request, frameKey: segment.key, frameId: p.frame,
      channel: segment.channel, purpose: request.purpose,
      attempts: [], state: 'claimed', disposition: null,
    };
    store.deliveries.set(key, delivery);
  }
  const attempt = {
    token: null,
    sentAtMs: envelope.frame.observedAtMs,
    sentBytes: p.sentBytes,
    leaseExpiresAtMs: null,
    outcome: p.receipt ? 'confirmed' : 'uncertain',
    receipt: p.receipt ?? null,
  };
  delivery.attempts.push(attempt);
  delivery.state = attempt.outcome;
  audit(store, envelope.receivedAtMs, 'gateway', 'delivery.recorded', `request:${p.request}`,
    { frameId: p.frame, sentBytes: p.sentBytes, outcome: attempt.outcome });
  return delivery;
}

export function viewDelivery(delivery) {
  return {
    request: delivery.request,
    frameId: delivery.frameId,
    channel: delivery.channel,
    purpose: delivery.purpose,
    state: delivery.state,
    disposition: delivery.disposition,
    attempts: delivery.attempts.map(a => ({
      token: a.token,
      sentAtMs: a.sentAtMs,
      sentBytes: a.sentBytes,
      leaseExpiresAtMs: a.leaseExpiresAtMs,
      outcome: a.outcome,
      receipt: a.receipt,
    })),
  };
}
