// 内存状态仓库 + 追加式审计日志。
// 审计日志只能由各项操作在执行真实状态迁移时写入，没有独立的“补记”入口。

export function createStore({ protocol = {}, terminals = {}, sessions = {}, leaseMs = 5000, nowMs = 0 } = {}) {
  return {
    protocol,          // 仓库规约：profiles.json 的 permissions
    leaseMs,           // 领取租约时长（场景毫秒）
    nowMs,             // 站点逻辑时钟（场景基准后的毫秒）
    terminals: new Map(Object.entries(terminals)),
    sessions: new Map(Object.entries(sessions)),
    consentEvents: [],   // {kind:'given'|'withdrawn', session, purpose, channels, atMs, seq}
    configPushes: [],    // 服务端下发采集配置的意图记录
    profileReceipts: [], // 车端实际生效回执（停止通道以回执为据）
    receiptKeys: new Set(), // 已入账回执的帧标识（重传去重）
    segments: new Map(),    // 帧标识 source|boot|seq -> 片段
    frameIndex: new Map(),  // 片段标识 frame -> 帧标识
    requests: new Map(),    // 申请/工单
    deliveries: new Map(),  // `${request}|${frameKey}` -> 交付事实
    credentials: new Map(), // 交付凭据 token -> 凭据
    credentialSeq: 0,
    audit: [],
  };
}

export function audit(store, atMs, actor, action, entity, details = {}) {
  store.audit.push({ seq: store.audit.length + 1, atMs, actor, action, entity, details });
}

export function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
