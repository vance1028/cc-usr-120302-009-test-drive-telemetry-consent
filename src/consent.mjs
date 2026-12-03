// 顾客授权与撤回。撤回自登记时起立即约束服务端新的交付；
// 车端是否已实际停止采集是另一回事（见 profiles.mjs 的停止回执）。

import { audit, fail } from './store.mjs';

const asList = value => [].concat(value);

export function giveConsent(store, { session, purpose, channels, atMs, actor }) {
  if (!store.sessions.has(session)) throw fail('SESSION_UNKNOWN', `会话 ${session} 未登记`);
  if (!Array.isArray(channels) || channels.length === 0) throw fail('CHANNELS_INVALID', '授权通道不能为空');
  for (const p of asList(purpose)) {
    store.consentEvents.push({ kind: 'given', session, purpose: p, channels: [...channels], atMs, seq: store.consentEvents.length });
    audit(store, atMs, actor, 'consent.given', `session:${session}`, { purpose: p, channels: [...channels] });
  }
}

export function withdrawConsent(store, { session, purpose, channels, atMs, actor }) {
  if (!store.sessions.has(session)) throw fail('SESSION_UNKNOWN', `会话 ${session} 未登记`);
  if (!Array.isArray(channels) || channels.length === 0) throw fail('CHANNELS_INVALID', '撤回通道不能为空');
  const effective = [];
  for (const p of asList(purpose)) {
    for (const channel of channels) {
      if (isConsentedAt(store, session, p, channel, atMs)) effective.push({ purpose: p, channel });
    }
    store.consentEvents.push({ kind: 'withdrawn', session, purpose: p, channels: [...channels], atMs, seq: store.consentEvents.length });
    audit(store, atMs, actor, 'consent.withdrawn', `session:${session}`, { purpose: p, channels: [...channels] });
  }
  return { effective };
}

// 某 (会话, 用途, 通道) 的授权窗口序列，to 为 null 表示仍有效。
export function consentWindows(store, session, purpose, channel) {
  const events = store.consentEvents
    .filter(e => e.session === session && e.purpose === purpose && e.channels.includes(channel))
    .sort((a, b) => a.atMs - b.atMs || a.seq - b.seq);
  const windows = [];
  let open = null;
  for (const e of events) {
    if (e.kind === 'given' && !open) open = { from: e.atMs };
    if (e.kind === 'withdrawn' && open) {
      windows.push({ from: open.from, to: e.atMs });
      open = null;
    }
  }
  if (open) windows.push({ from: open.from, to: null });
  return windows;
}

export function isConsentedAt(store, session, purpose, channel, atMs) {
  return consentWindows(store, session, purpose, channel)
    .some(w => w.from <= atMs && (w.to === null || atMs < w.to));
}

// 片段观察区间必须完整落在某个授权窗口内，才允许向该用途交付。
export function consentWindowCovering(store, session, purpose, channel, range) {
  return consentWindows(store, session, purpose, channel)
    .find(w => w.from <= range[0] && (range[1] ?? Infinity) <= (w.to ?? Infinity)) ?? null;
}

export function lastWithdrawal(store, session, purpose) {
  const events = store.consentEvents.filter(e => e.kind === 'withdrawn' && e.session === session && e.purpose === purpose);
  return events.length ? Math.max(...events.map(e => e.atMs)) : null;
}
