# 设计：采集生效、授权撤回与逐次证据交付

本项目把"网关一次补传按整包交给申请方"改为：补传逐条入账进证据库，交付按
(申请, 片段) 逐次发生，并在每次交付时按当前授权与仓库规约重新判定。

## 时间与区间

所有时间为场景基准后的毫秒。区间左闭右开 `[from, to)`，`to = null` 表示尚无终点。

## 证据库事实

- **片段（segment）**：车端上传的最小证据单位，保留采集会话、通道、原观察区间、
  终端状态（`sealed` / `cache-evicted`）、来源设备与 boot、全部投递封装。
  重传只换投递封装（`deliveryId`），原帧按 `source|boot|seq` 去重。
- **授权事件**：`given` / `withdrawn`，按 (会话, 用途, 通道) 折叠成授权窗口。
  撤回自**登记时**起立即约束服务端新的交付。
- **配置回执**：`profile-applied` 是车端实际应用采集配置的回执。通道实际停止
  以回执为据；撤回登记之后、停止回执到达之前的区间由
  `pendingStopIntervals` 明示（`stoppedAtMs = null` 即设备尚未回报停止）。
- **交付事实（delivery）**：每个 (申请, 片段) 一条，含全部投递尝试
  （attempts）。凭据绑定 (申请, 片段, 用途)，不同用途、不同申请之间不能借用。

## 交付状态机

```
claimed --租约内确认--> confirmed
claimed --租约过期-----> uncertain --字节吻合的迟到核对/续领核对--> confirmed-late
uncertain --用途已失效--> disposition = audit-only（仅可核对，不得重发）
uncertain --授权仍有效--> 允许同一申请重新领取（新尝试），确认后
                         disposition = fulfilled-by-redelivery
```

交付不明（uncertain）的片段**不能**转给另一用途当作已核验：另一用途的申请
只能建立自己的交付事实，用自己的凭据领取与确认。

## 交付判定（每次领取时重新计算）

- 用途要求活跃授权（follow-up）：领取时授权必须有效，且片段观察区间必须完整
  落在某个授权窗口内。撤回后采集的片段永不交付该用途，即使日后重新授权。
- 用途要求工单（event-review）：范围取登记工单与仓库规约许可的交集
  （许可通道、区间上限、必需通道、处理截止时间），交付区间为
  观察区间 ∩ 工单区间。与回访授权互不相干。
- 终端状态为 `cache-evicted` 的片段不可交付，但登记在案，缺口原因可查。

## 复核保全工单

- 只在仓库规约明确许可的范围内保留旧记录（`retainedRecords`），登记时即校验。
- 不重新开启采集：工单没有任何触发配置下发的路径，配置下发是独立的技术角色操作。
- 最小资料承诺 = 规约必需通道在工单区间内的可交付记录。覆盖缺口明示：
  采集仍在进行则 `awaitingUploads`，通道已停采则 `waitingReopen`。

## 续领与三桶

`POST /requests/:id/resume`（或网关 `resume-request` 入账）执行真实续领：
先结算过期租约，再按 `lastKnownBytes` 核对未确认投递（字节吻合 → 补确认），
仍处交付不明且用途已失效的投递转为 `audit-only`。门店可随时查询：

- `confirmed`：对方已确认接收的片段（含补确认）；
- `unconfirmed`：传输未确认的片段及其处置状态；
- `stillAllowed`：仍然允许继续给出的资料（含裁剪后的交付区间）；
- `blocked`：被拦片段及原因；`waitingReopen`：哪份请求要等待重开、依据为何。

## 审计

所有状态迁移由操作实时写入追加式审计日志；系统没有"编辑日志冒充完成"的入口。

## 车端本地模拟

`VehicleSimulator` 模拟接收配置、断开与重连、有限缓存（超限淘汰最旧片段并
补报 `cache-evicted` 通知），并以本地应用配置的时刻记录各通道采样实际停止
的时间（`stopReport`）。产出的封装与 `fixtures/capture.ndjson` 同构。

## 模块

| 文件 | 职责 |
| --- | --- |
| `src/interval.mjs` | 区间交/差/包含 |
| `src/store.mjs` | 状态仓库、审计、错误 |
| `src/consent.mjs` | 授权/撤回、授权窗口 |
| `src/profiles.mjs` | 配置下发与回执、停止未回报区间 |
| `src/segments.mjs` | 片段登记、重传去重、淘汰登记 |
| `src/requests.mjs` | 申请/工单登记，规约校验 |
| `src/deliveries.mjs` | 交付判定、领取/确认/续领、凭据 |
| `src/status.mjs` | 三桶、覆盖缺口、等待重开、核对视图 |
| `src/ingest.mjs` | 网关补传逐条入账 |
| `src/vehicle/simulator.mjs` | 车端本地模拟 |
| `src/server.mjs` | HTTP API |
