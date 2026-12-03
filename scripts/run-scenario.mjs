// 回放 fixtures/capture.ndjson：网关补传逐条入账（不整包移交），
// 随后演示撤回后的回访续领三桶、复核人员独立取件、停止未回报区间与等待重开依据。

import { readFileSync } from 'node:fs';
import { readCapture } from '../tools/read-capture.mjs';
import { createStore } from '../src/store.mjs';
import { registerRequest } from '../src/requests.mjs';
import { ingestEnvelope } from '../src/ingest.mjs';
import { claimSegment, confirmClaim } from '../src/deliveries.mjs';
import { requestStatus, segmentProvenance } from '../src/status.mjs';
import { pendingStopIntervals } from '../src/profiles.mjs';

const profiles = JSON.parse(readFileSync(new URL('../fixtures/profiles.json', import.meta.url), 'utf8'));
const store = createStore({
  protocol: profiles.permissions,
  terminals: { [profiles.terminal.id]: profiles.terminal },
  sessions: profiles.sessions,
});

const show = (title, value) => {
  process.stdout.write(`\n=== ${title} ===\n${JSON.stringify(value, null, 2)}\n`);
};

// 逐条入账；授权生效后、首条历史投递到达前，店员在 46000 登记回访申请 follow-5。
// 在撤回登记后、停止回执到达前打印一次“设备尚未回报停止”的区间。
const envelopes = readCapture(new URL('../fixtures/capture.ndjson', import.meta.url));
let registered = false;
for (const envelope of envelopes) {
  if (!registered && envelope.receivedAtMs > 46000) {
    registerRequest(store, {
      id: 'follow-5', purpose: 'follow-up', session: 'drive-a',
      range: [10000, 106000], channels: ['pos', 'cabin'], atMs: 46000,
    }, { id: 'sales-1', role: 'sales' });
    registered = true;
  }
  const result = ingestEnvelope(store, envelope);
  if (envelope.frame.kind === 'consent-withdrawn') {
    show(`撤回登记于 ${envelope.receivedAtMs}：设备尚未回报停止的区间（to=null 表示仍未回报）`,
      pendingStopIntervals(store, 'drive-a'));
  }
  if (envelope.frame.kind === 'resume-request') {
    show(`续领请求 ${envelope.frame.payload.request} 执行结果（字节吻合的未确认投递被补确认）`, result);
  }
  if (result.duplicate) {
    show(`重传封装 ${envelope.deliveryId} 已按原帧去重`, result);
  }
}

// 复核人员独立取件：工单 x94 允许 status/pos，与回访授权互不相干。
const reviewer = { id: 'reviewer-1', role: 'reviewer' };
const claimZ4 = claimSegment(store, { requestId: 'x94', frameId: 'z4', atMs: 95000, actor: reviewer });
confirmClaim(store, { token: claimZ4.token, receivedBytes: 420, atMs: 95100, actor: reviewer });
const claimZ5 = claimSegment(store, { requestId: 'x94', frameId: 'z5', atMs: 95200, actor: reviewer });
confirmClaim(store, { token: claimZ5.token, receivedBytes: 300, atMs: 95300, actor: reviewer });
show('复核工单 x94 独立取件后的状态', requestStatus(store, 'x94', 96000));

// 回访申请 follow-5：续领已执行，三桶与等待重开依据。
show('回访申请 follow-5 的三桶与等待重开依据', requestStatus(store, 'follow-5', 96000));

// 撤回后回访侧尝试新领取：被拦并给出原因。
try {
  claimSegment(store, { requestId: 'follow-5', frameId: 'z6', atMs: 96000, actor: { id: 'sales-1', role: 'sales' } });
} catch (error) {
  show('撤回后回访领取 z6 被拦', { code: error.code, message: error.message });
}

// 复核侧尝试领取工单许可外的 cabin 片段：同样被拦。
try {
  claimSegment(store, { requestId: 'x94', frameId: 'z6', atMs: 96000, actor: reviewer });
} catch (error) {
  show('复核领取工单许可外通道 z6 被拦', { code: error.code, message: error.message });
}

// 每份资料的核对视图：来自哪个设备区间、交给过哪一方、投递不明的处置状态。
show('片段 z5 的核对视图（同一片段服务两份申请，凭据各自独立）', segmentProvenance(store, 'z5'));
show('片段 z6 的核对视图（撤回后、停止回报前采集，仅保留不交付）', segmentProvenance(store, 'z6'));

show('停止回报后的区间（设备回执为据）', pendingStopIntervals(store, 'drive-a'));
show('审计日志条数', { entries: store.audit.length });
