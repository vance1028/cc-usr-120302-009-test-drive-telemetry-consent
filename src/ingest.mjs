// 网关补传入账：逐条封装执行真实状态迁移，绝不把整包直接交给任何申请方。
// 片段入片段库，交付事实归交付事实，续领请求当场执行续领逻辑。

import { giveConsent, withdrawConsent } from './consent.mjs';
import { recordProfileReceipt } from './profiles.mjs';
import { ingestBufferedFrame, ingestEvictionNotice } from './segments.mjs';
import { registerRequest } from './requests.mjs';
import { recordOldDelivery, resumeRequest } from './deliveries.mjs';
import { fail } from './store.mjs';

export function ingestEnvelope(store, envelope) {
  const { frame } = envelope;
  const p = frame.payload;
  switch (frame.kind) {
    case 'consent-given':
      giveConsent(store, { session: p.session, purpose: p.purposes, channels: p.channels, atMs: envelope.receivedAtMs, actor: frame.source });
      return { kind: frame.kind };
    case 'consent-withdrawn': {
      const result = withdrawConsent(store, { session: p.session, purpose: p.purposes, channels: p.channels, atMs: envelope.receivedAtMs, actor: frame.source });
      return { kind: frame.kind, effective: result.effective };
    }
    case 'profile-applied': {
      const result = recordProfileReceipt(store, {
        frameKey: `${frame.source}|${frame.boot}|${frame.seq}`,
        terminal: frame.source, session: p.session, profile: p.profile,
        channels: p.channels, appliedAtMs: frame.observedAtMs, actor: frame.source,
      });
      return { kind: frame.kind, duplicate: result.duplicate };
    }
    case 'buffered-frame': {
      const result = ingestBufferedFrame(store, envelope);
      return { kind: frame.kind, frame: p.frame, retry: result.retry };
    }
    case 'cache-evicted':
      ingestEvictionNotice(store, envelope);
      return { kind: frame.kind, frame: p.frame };
    case 'service-event': {
      // 合成保全复核工单登记：范围取登记工单与规约许可的交集（登记时即校验）。
      const request = registerRequest(store, {
        id: p.case, purpose: 'event-review', session: p.session,
        range: p.range, channels: p.channels, caseId: p.case, atMs: envelope.receivedAtMs,
      }, { id: frame.source, role: 'system' });
      return { kind: frame.kind, request: request.id, deadlineMs: request.deadlineMs };
    }
    case 'old-delivery':
      recordOldDelivery(store, envelope);
      return { kind: frame.kind, request: p.request, frame: p.frame };
    case 'resume-request': {
      const result = resumeRequest(store, {
        requestId: p.request, lastKnownBytes: p.lastKnownBytes ?? null,
        atMs: envelope.receivedAtMs, actor: frame.source,
      });
      return { kind: frame.kind, request: p.request, ...result };
    }
    default:
      throw fail('KIND_UNKNOWN', `未知消息类型 ${frame.kind}`);
  }
}

export function ingestAll(store, envelopes) {
  return envelopes.map(envelope => ingestEnvelope(store, envelope));
}
