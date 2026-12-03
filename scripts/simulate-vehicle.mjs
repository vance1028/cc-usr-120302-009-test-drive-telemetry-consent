// 车端本地模拟：接收配置、断开与重连、有限缓存淘汰、记录通道采样实际停止的时刻。
// 输出与 fixtures/capture.ndjson 同构的 NDJSON，可交给服务端入账。

import { VehicleSimulator } from '../src/vehicle/simulator.mjs';

const sim = new VehicleSimulator({ terminalId: 'log-04', session: 'drive-b', bufferBytes: 1400, boot: 'sim' });
const envelopes = [];
const push = (...items) => envelopes.push(...items);

// 在线：应用 extended 配置，回执立即上报。
push(...sim.applyConfig({ profile: 'extended', channels: ['status', 'pos', 'cabin'], atMs: 1000 }));

// 断开：采样继续，片段进入有限缓存（1400 字节）。
sim.disconnect();
push(...sim.sample({ channel: 'status', range: [2000, 2600], bytes: 420, atMs: 2000, frameId: 's1', attributes: { state: 'active' } }));
push(...sim.sample({ channel: 'pos', range: [2100, 2500], bytes: 300, atMs: 2100, frameId: 'p1', attributes: { point: [4, 8] } }));
push(...sim.sample({ channel: 'cabin', range: [3000, 3800], bytes: 540, atMs: 3000, frameId: 'c1', attributes: { button: 'audio' } }));
// 再采一段 800 字节：缓存 2060 超限，最旧的 s1、p1 被依次淘汰。
push(...sim.sample({ channel: 'cabin', range: [4000, 4600], bytes: 800, atMs: 4000, frameId: 'c2', attributes: { button: 'nav' } }));

// 重连：先补传积压片段，再补报缓存淘汰通知。
push(...sim.reconnect(9000));

// 服务端下发的受限配置到达车端：pos/cabin 采样在此刻实际停止。
push(...sim.applyConfig({ profile: 'status-only', channels: ['status'], atMs: 9500 }));

for (const envelope of envelopes) {
  process.stdout.write(JSON.stringify(envelope) + '\n');
}
process.stderr.write(`\n通道采样实际停止时刻：${JSON.stringify(sim.stopReport())}\n`);
