// 上传片段登记：每个片段保留采集会话、通道、原观察区间和终端状态。
// 重传只更换投递封装（deliveryId），原帧按 source|boot|seq 去重。

import { audit, fail } from './store.mjs';

const ATTRIBUTE_KEYS = ['point', 'state', 'button'];

export function ingestBufferedFrame(store, envelope) {
  const { frame } = envelope;
  const p = frame.payload;
  const key = `${frame.source}|${frame.boot}|${frame.seq}`;
  const existing = store.segments.get(key);
  if (existing) {
    existing.envelopes.push({ deliveryId: envelope.deliveryId, receivedAtMs: envelope.receivedAtMs });
    audit(store, envelope.receivedAtMs, 'gateway', 'segment.retry', `frame:${existing.frameId}`, { deliveryId: envelope.deliveryId });
    return { segment: existing, retry: true };
  }
  if (store.frameIndex.has(p.frame)) throw fail('FRAME_ID_CONFLICT', `片段标识 ${p.frame} 已被其他设备帧使用`);
  const segment = {
    key,
    frameId: p.frame,
    session: p.session,
    channel: p.channel,
    bytes: p.bytes,
    range: [...p.range],
    attributes: Object.fromEntries(ATTRIBUTE_KEYS.filter(k => k in p).map(k => [k, p[k]])),
    terminalState: p.terminalState ?? 'sealed',
    source: frame.source,
    boot: frame.boot,
    seq: frame.seq,
    observedAtMs: frame.observedAtMs,
    envelopes: [{ deliveryId: envelope.deliveryId, receivedAtMs: envelope.receivedAtMs }],
    firstReceivedAtMs: envelope.receivedAtMs,
  };
  store.segments.set(key, segment);
  store.frameIndex.set(p.frame, key);
  audit(store, envelope.receivedAtMs, 'gateway', 'segment.ingested', `frame:${p.frame}`,
    { session: p.session, channel: p.channel, range: p.range, terminalState: segment.terminalState });
  return { segment, retry: false };
}

// 车端缓存淘汰通知：片段已不可交付，但登记其存在与终端状态，缺口原因可查。
export function ingestEvictionNotice(store, envelope) {
  const { frame } = envelope;
  const p = frame.payload;
  const key = `${frame.source}|${frame.boot}|${frame.seq}`;
  if (store.segments.has(key)) return { segment: store.segments.get(key), retry: true };
  const segment = {
    key,
    frameId: p.frame,
    session: p.session,
    channel: p.channel,
    bytes: p.bytes ?? null,
    range: [...p.range],
    attributes: {},
    terminalState: 'cache-evicted',
    source: frame.source,
    boot: frame.boot,
    seq: frame.seq,
    observedAtMs: frame.observedAtMs,
    envelopes: [{ deliveryId: envelope.deliveryId, receivedAtMs: envelope.receivedAtMs }],
    firstReceivedAtMs: envelope.receivedAtMs,
  };
  store.segments.set(key, segment);
  store.frameIndex.set(p.frame, key);
  audit(store, envelope.receivedAtMs, 'gateway', 'segment.evicted', `frame:${p.frame}`,
    { session: p.session, channel: p.channel, range: p.range });
  return { segment, retry: false };
}

export function requireSegmentByFrameId(store, frameId) {
  const key = store.frameIndex.get(frameId);
  if (!key) throw fail('SEGMENT_UNKNOWN', `片段 ${frameId} 不存在`);
  return store.segments.get(key);
}

export function sessionSegments(store, session) {
  return [...store.segments.values()]
    .filter(s => s.session === session)
    .sort((a, b) => a.range[0] - b.range[0]);
}
