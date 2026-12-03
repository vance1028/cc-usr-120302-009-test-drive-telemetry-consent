// 申请/工单登记。登记时即按仓库规约（protocol）校验：
// 角色、工单必需性、许可通道、区间上限、必需通道、活跃授权。

import { audit, fail } from './store.mjs';
import { isConsentedAt } from './consent.mjs';

export function registerRequest(store, { id, purpose, session, range, channels, caseId = null, atMs }, actor) {
  const perm = store.protocol[purpose];
  if (!perm) throw fail('PURPOSE_UNKNOWN', `未知用途 ${purpose}`);
  if (actor.role !== 'system' && !(perm.roles ?? []).includes(actor.role)) {
    throw fail('ROLE_FORBIDDEN', `角色 ${actor.role} 无权登记用途 ${purpose} 的申请`);
  }
  if (!store.sessions.has(session)) throw fail('SESSION_UNKNOWN', `会话 ${session} 未登记`);
  if (!Array.isArray(range) || range.length !== 2 || !(range[0] < range[1])) throw fail('RANGE_INVALID', '申请区间无效');
  if (!Array.isArray(channels) || channels.length === 0) throw fail('CHANNELS_INVALID', '申请通道不能为空');
  if (perm.requiresCase && !caseId) throw fail('CASE_REQUIRED', `用途 ${purpose} 必须登记工单`);
  if (perm.allowedChannels) {
    const extra = channels.filter(c => !perm.allowedChannels.includes(c));
    if (extra.length) throw fail('CHANNEL_OUT_OF_PROTOCOL', `通道超出仓库规约许可：${extra.join(',')}`);
  }
  if (perm.maxIntervalMs && range[1] - range[0] > perm.maxIntervalMs) {
    throw fail('RANGE_OUT_OF_PROTOCOL', `工单区间超出规约上限 ${perm.maxIntervalMs}ms`);
  }
  if (perm.minimumChannels) {
    const missing = perm.minimumChannels.filter(c => !channels.includes(c));
    if (missing.length) throw fail('MIN_CHANNELS_MISSING', `工单缺少规约必需通道：${missing.join(',')}`);
  }
  if (perm.requiresActiveConsent) {
    const unconsented = channels.filter(c => !isConsentedAt(store, session, purpose, c, atMs));
    if (unconsented.length) throw fail('CONSENT_REQUIRED', `通道未获顾客授权：${unconsented.join(',')}`);
  }
  if (store.requests.has(id)) throw fail('REQUEST_EXISTS', `申请 ${id} 已登记`);
  const request = {
    id, purpose, session,
    range: [...range],
    channels: [...channels],
    caseId,
    requesterRole: actor.role,
    registeredAtMs: atMs,
    deadlineMs: perm.deadlineMs ? atMs + perm.deadlineMs : null,
    state: 'open',
  };
  store.requests.set(id, request);
  audit(store, atMs, actor.id ?? actor.role, 'request.registered', `request:${id}`,
    { purpose, range: request.range, channels: request.channels, caseId, deadlineMs: request.deadlineMs });
  return request;
}

export function requireRequest(store, id) {
  const request = store.requests.get(id);
  if (!request) throw fail('REQUEST_UNKNOWN', `申请 ${id} 未登记`);
  return request;
}
