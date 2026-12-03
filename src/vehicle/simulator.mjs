// 车端本地模拟：接收采集配置、断开与重连、有限缓存、记录各通道采样实际停止的时刻。
// 产出的封装与 fixtures/capture.ndjson 同构，可直接交给服务端入账。

export class VehicleSimulator {
  constructor({ terminalId, session, bufferBytes, boot = 'sim' }) {
    this.terminalId = terminalId;
    this.session = session;
    this.bufferBytes = bufferBytes;
    this.boot = boot;
    this.seq = 0;
    this.deliverySeq = 0;
    this.linkUp = true;
    this.profile = null;
    this.activeChannels = new Set();
    this.stopTimes = new Map(); // channel -> 实际停止采样的时刻
    this.buffer = [];           // 离线期间积压的片段 [{frame, bytes}]
    this.pendingReceipts = [];  // 离线期间生效但尚未上报的配置回执帧
    this.evictionNotices = [];  // 缓存淘汰通知 [{frame, evictedAtMs}]
  }

  makeFrame(kind, observedAtMs, payload) {
    return { source: this.terminalId, boot: this.boot, seq: ++this.seq, kind, observedAtMs, payload };
  }

  makeEnvelope(frame, receivedAtMs) {
    return { deliveryId: `${this.terminalId}-d${++this.deliverySeq}`, receivedAtMs, frame };
  }

  // 应用采集配置：立即改变本地采样集合，并生成生效回执（在线即报，离线积压）。
  applyConfig({ profile, channels, atMs }) {
    for (const channel of this.activeChannels) {
      if (!channels.includes(channel) && !this.stopTimes.has(channel)) this.stopTimes.set(channel, atMs);
    }
    for (const channel of channels) this.stopTimes.delete(channel); // 通道重开则清除停止记录
    this.profile = profile;
    this.activeChannels = new Set(channels);
    const receipt = this.makeFrame('profile-applied', atMs, { session: this.session, profile, channels: [...channels] });
    if (this.linkUp) return [this.makeEnvelope(receipt, atMs)];
    this.pendingReceipts.push(receipt);
    return [];
  }

  // 采集一个片段：通道未在采集集合内则丢弃；离线则进入有限缓存，超限淘汰最旧片段。
  sample({ channel, range, bytes, atMs, frameId = null, attributes = {} }) {
    if (!this.activeChannels.has(channel)) return [];
    const frame = this.makeFrame('buffered-frame', atMs, {
      session: this.session,
      frame: frameId ?? `seg-${this.seq + 1}`,
      channel, bytes, range, ...attributes,
    });
    if (this.linkUp) return [this.makeEnvelope(frame, atMs)];
    this.buffer.push({ frame, bytes });
    this.evictOverflow(atMs);
    return [];
  }

  evictOverflow(atMs) {
    let total = this.buffer.reduce((sum, item) => sum + item.bytes, 0);
    while (total > this.bufferBytes && this.buffer.length) {
      const oldest = this.buffer.shift();
      total -= oldest.bytes;
      this.evictionNotices.push({ frame: oldest.frame, evictedAtMs: atMs });
    }
  }

  disconnect() {
    this.linkUp = false;
  }

  // 重连后逐条补传：先配置回执，再积压片段，最后缓存淘汰通知。绝不整包移交申请方。
  reconnect(atMs) {
    this.linkUp = true;
    const out = [];
    for (const receipt of this.pendingReceipts.splice(0)) out.push(this.makeEnvelope(receipt, atMs));
    for (const item of this.buffer.splice(0)) out.push(this.makeEnvelope(item.frame, atMs));
    for (const notice of this.evictionNotices.splice(0)) {
      const p = notice.frame.payload;
      out.push(this.makeEnvelope(this.makeFrame('cache-evicted', notice.evictedAtMs, {
        session: this.session, frame: p.frame, channel: p.channel, range: p.range, bytes: p.bytes,
      }), atMs));
    }
    return out;
  }

  // 各通道采样实际停止的时刻（以本地应用配置的时间为准）。
  stopReport() {
    return Object.fromEntries(this.stopTimes);
  }
}
