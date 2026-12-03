// 采集配置：服务端下发只是意图，通道实际停止以车端配置回执（profile-applied）为据。
// 撤回登记之后、停止回执到达之前的区间必须明示（pendingStopIntervals）。

import { audit } from './store.mjs';

export function pushConfig(store, { terminal, session, profile, channels, atMs, actor }) {
  store.configPushes.push({ terminal, session, profile, channels: [...channels], pushedAtMs: atMs });
  audit(store, atMs, actor, 'config.pushed', `terminal:${terminal}`, { session, profile, channels: [...channels] });
}

export function recordProfileReceipt(store, { frameKey, terminal, session, profile, channels, appliedAtMs, actor }) {
  if (store.receiptKeys.has(frameKey)) return { duplicate: true };
  store.receiptKeys.add(frameKey);
  store.profileReceipts.push({ terminal, session, profile, channels: [...channels], appliedAtMs });
  audit(store, appliedAtMs, actor, 'config.receipt', `terminal:${terminal}`, { session, profile, channels: [...channels] });
  return { duplicate: false };
}

// sinceMs 之后第一份不再包含该通道的回执，即为该通道实际停止的时刻；没有则为 null（尚未回报）。
export function stopEvidenceAt(store, session, channel, sinceMs) {
  const receipts = store.profileReceipts
    .filter(r => r.session === session)
    .sort((a, b) => a.appliedAtMs - b.appliedAtMs);
  const hit = receipts.find(r => r.appliedAtMs >= sinceMs && !r.channels.includes(channel));
  return hit ? hit.appliedAtMs : null;
}

// 每次撤回涉及的 (用途, 通道)：撤回时刻、设备回报停止时刻（null = 尚未回报）。
export function pendingStopIntervals(store, session) {
  const out = [];
  for (const w of store.consentEvents.filter(e => e.kind === 'withdrawn' && e.session === session)) {
    for (const channel of w.channels) {
      const stoppedAtMs = stopEvidenceAt(store, session, channel, w.atMs);
      out.push({ purpose: w.purpose, channel, withdrawnAtMs: w.atMs, stoppedAtMs, pending: stoppedAtMs === null });
    }
  }
  return out;
}

// 该通道当前是否仍在采集：以最新一份配置回执为准；没有任何回执时返回 null（未知）。
export function isChannelCollected(store, session, channel) {
  const receipts = store.profileReceipts
    .filter(r => r.session === session)
    .sort((a, b) => a.appliedAtMs - b.appliedAtMs);
  if (!receipts.length) return null;
  return receipts[receipts.length - 1].channels.includes(channel);
}
