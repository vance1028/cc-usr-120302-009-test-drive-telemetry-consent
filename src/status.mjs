// 门店/复核视角的状态查询：三桶（已确认 / 传输未确认 / 仍可继续给出）、
// 被拦片段及原因、设备尚未回报停止的区间、工单最小资料覆盖与缺口、等待重开依据。

import { intersect, subtractMany } from './interval.mjs';
import { isConsentedAt, lastWithdrawal } from './consent.mjs';
import { isChannelCollected, pendingStopIntervals } from './profiles.mjs';
import { sessionSegments } from './segments.mjs';
import { requireRequest } from './requests.mjs';
import { deliverableAt, expireLeases, REASONS } from './deliveries.mjs';

export function requestStatus(store, requestId, atMs) {
  expireLeases(store, atMs);
  const request = requireRequest(store, requestId);
  const perm = store.protocol[request.purpose] ?? {};

  const confirmed = [];
  const unconfirmed = [];
  const inProgress = [];
  const confirmedKeys = new Set();
  for (const delivery of store.deliveries.values()) {
    if (delivery.request !== requestId) continue;
    const segment = store.segments.get(delivery.frameKey);
    const last = delivery.attempts[delivery.attempts.length - 1];
    if (delivery.state === 'confirmed' || delivery.state === 'confirmed-late') {
      confirmedKeys.add(delivery.frameKey);
      confirmed.push({
        frameId: delivery.frameId, channel: delivery.channel, range: segment.range,
        bytes: last.receipt?.bytes ?? last.sentBytes,
        confirmedLate: delivery.state === 'confirmed-late',
        receipt: last.receipt,
      });
    } else if (delivery.state === 'uncertain') {
      unconfirmed.push({
        frameId: delivery.frameId, channel: delivery.channel, range: segment.range,
        sentBytes: last.sentBytes,
        disposition: delivery.disposition ?? 'pending-resolution',
      });
    } else {
      inProgress.push({
        frameId: delivery.frameId, channel: delivery.channel, range: segment.range,
        sentBytes: last.sentBytes, leaseExpiresAtMs: last.leaseExpiresAtMs,
      });
    }
  }

  const stillAllowed = [];
  const blocked = [];
  for (const segment of sessionSegments(store, request.session)) {
    if (confirmedKeys.has(segment.key)) continue;
    const relevant = request.channels.includes(segment.channel)
      || (perm.allowedChannels ?? []).includes(segment.channel);
    if (!relevant) continue;
    const verdict = deliverableAt(store, request, segment, atMs);
    if (verdict.ok) {
      stillAllowed.push({
        frameId: segment.frameId, channel: segment.channel,
        deliverableRange: verdict.deliverableRange, observedRange: segment.range,
        bytes: segment.bytes, terminalState: segment.terminalState,
      });
    } else {
      blocked.push({
        frameId: segment.frameId, channel: segment.channel, observedRange: segment.range,
        terminalState: segment.terminalState, reason: verdict.reason, message: REASONS[verdict.reason] ?? verdict.reason,
      });
    }
  }

  // 复核保全工单：最小资料承诺 = 规约必需通道在工单区间内的可交付记录覆盖情况。
  let coverage = null;
  if (perm.minimumChannels) {
    coverage = perm.minimumChannels.map(channel => {
      const pieces = sessionSegments(store, request.session)
        .filter(s => s.channel === channel && s.terminalState !== 'cache-evicted')
        .map(s => intersect(s.range, request.range))
        .filter(Boolean);
      return { channel, covered: pieces, gaps: subtractMany(request.range, pieces) };
    });
  }

  let waitingReopen = null;
  let awaitingUploads = null;
  if (perm.requiresActiveConsent && stillAllowed.length === 0) {
    const anyConsentNow = request.channels.some(c => isConsentedAt(store, request.session, request.purpose, c, atMs));
    const consentBlocked = blocked.some(b => b.reason === 'consent-not-active' || b.reason === 'observed-outside-consent-window');
    if (!anyConsentNow && consentBlocked) {
      waitingReopen = {
        reason: 'purpose-consent-withdrawn',
        since: lastWithdrawal(store, request.session, request.purpose),
        message: '用途授权已撤回，该申请需等待顾客重新授权后才能继续交付',
      };
    }
  }
  if (coverage) {
    const gaps = coverage.flatMap(c => c.gaps.map(range => ({ channel: c.channel, range })));
    if (gaps.length) {
      const stopped = coverage.filter(c => c.gaps.length && isChannelCollected(store, request.session, c.channel) === false);
      if (stopped.length) {
        waitingReopen = {
          reason: 'collection-stopped',
          channels: stopped.map(c => c.channel),
          message: '最小资料承诺所需通道已停止采集，该工单需等待采集重开',
        };
      } else {
        awaitingUploads = { gaps, message: '最小资料承诺仍有缺口，采集仍在进行，等待设备后续上传' };
      }
    }
  }

  // 保全工单只在仓库规约许可范围内保留旧记录。
  let retainedRecords = null;
  if (perm.requiresCase) {
    retainedRecords = sessionSegments(store, request.session)
      .filter(s => request.channels.includes(s.channel)
        && (perm.allowedChannels ?? [s.channel]).includes(s.channel)
        && intersect(s.range, request.range))
      .map(s => ({ frameId: s.frameId, channel: s.channel, observedRange: s.range, terminalState: s.terminalState }));
  }

  return {
    request: {
      id: request.id, purpose: request.purpose, session: request.session,
      range: request.range, channels: request.channels, caseId: request.caseId,
      registeredAtMs: request.registeredAtMs, deadlineMs: request.deadlineMs, state: request.state,
    },
    atMs,
    confirmed,
    unconfirmed,
    inProgress,
    stillAllowed,
    blocked,
    pendingStopIntervals: pendingStopIntervals(store, request.session),
    coverage,
    retainedRecords,
    awaitingUploads,
    waitingReopen,
  };
}

// 每份可交付资料的核对视图：来自哪个设备区间、交给过哪一方、
// 此前投递不明的处置状态、是否落在撤回后/停止未回报区间内。
export function segmentProvenance(store, frameId, atMs = null) {
  const key = store.frameIndex.get(frameId);
  if (!key) {
    const error = new Error(`片段 ${frameId} 不存在`);
    error.code = 'SEGMENT_UNKNOWN';
    throw error;
  }
  const segment = store.segments.get(key);
  const deliveries = [...store.deliveries.values()]
    .filter(d => d.frameKey === key)
    .map(d => ({
      request: d.request,
      purpose: d.purpose,
      state: d.state,
      disposition: d.disposition,
      attempts: d.attempts.map(a => ({
        sentAtMs: a.sentAtMs, sentBytes: a.sentBytes, outcome: a.outcome, receipt: a.receipt,
      })),
    }));

  const flags = [];
  for (const w of store.consentEvents.filter(e => e.kind === 'withdrawn' && e.session === segment.session && e.channels.includes(segment.channel))) {
    if (segment.range[0] >= w.atMs) {
      flags.push({ type: 'collected-after-withdrawal', purpose: w.purpose, withdrawnAtMs: w.atMs });
    }
  }
  for (const p of pendingStopIntervals(store, segment.session)) {
    if (p.channel === segment.channel && segment.range[0] >= p.withdrawnAtMs
        && (p.stoppedAtMs === null || segment.range[0] < p.stoppedAtMs)) {
      flags.push({ type: 'during-pending-stop', purpose: p.purpose, from: p.withdrawnAtMs, to: p.stoppedAtMs });
    }
  }

  return {
    frameId: segment.frameId,
    device: segment.source,
    boot: segment.boot,
    session: segment.session,
    channel: segment.channel,
    observedRange: segment.range,
    terminalState: segment.terminalState,
    bytes: segment.bytes,
    envelopes: segment.envelopes,
    firstReceivedAtMs: segment.firstReceivedAtMs,
    flags,
    deliveries,
  };
}
