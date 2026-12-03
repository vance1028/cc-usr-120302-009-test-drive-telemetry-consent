# 试驾车遥测的采集授权与证据交付

模拟采集配置、顾客确认和复核事实。定位是虚构平面坐标，场景和人员均为合成标识，权限口径仅适用于本项目演练。

本地资料使用 Node.js 22 或更新版本，无第三方依赖。

- `npm run check` 检视默认采集文件的消息类型与数量，可传入另一个 NDJSON 文件。
- `npm test` 运行输入资料与系统行为测试。
- `npm run scenario` 回放 `fixtures/capture.ndjson`：补传逐条入账、撤回后回访续领三桶、复核人员独立取件、停止未回报区间与等待重开依据。
- `npm run sim` 车端本地模拟：接收配置、断开与重连、有限缓存淘汰，输出同构 NDJSON 并报告各通道采样实际停止的时刻。
- `npm start` 启动证据交付服务（默认 8080 端口，`--port` 可改）。

`fixtures/profiles.json` 保存合成档案和规则（仓库规约），`fixtures/capture.ndjson` 记录采集原件。字段约定见 [采集资料](docs/capture.md)，交付模型与规则见 [设计](docs/design.md)。

## HTTP 接口

身份经请求头 `x-actor-id` / `x-actor-role`（`customer` / `sales` / `reviewer` / `technician` / `gateway`）传入，时间用场景毫秒 `atMs`。

- `POST /sessions` 登记试驾会话（sales）
- `POST /sessions/:id/consents` 顾客授权；`POST /sessions/:id/withdrawals` 顾客撤回（立即约束新的回访交付）
- `GET /sessions/:id/pending-stop` 设备尚未回报停止的区间
- `POST /devices/:id/config` 下发采集配置（technician；实际停止以车端回执为据）
- `POST /ingest` 网关补传逐条入账（gateway；不整包移交任何申请方）
- `POST /requests` 登记回访申请或复核保全工单（按仓库规约校验）
- `POST /requests/:id/claims` 逐段领取，返回交付凭据；`POST /claims/:token/confirm` 确认接收
- `POST /requests/:id/resume` 续领：核对未确认投递，返回三桶
- `GET /requests/:id/status` 已确认 / 传输未确认 / 仍可继续给出 / 被拦原因 / 覆盖缺口 / 等待重开依据
- `GET /segments/:frameId/provenance` 每份资料核对：来自哪个设备区间、交给哪一方、投递不明的处置状态
- `GET /audit` 追加式审计日志（只读）
