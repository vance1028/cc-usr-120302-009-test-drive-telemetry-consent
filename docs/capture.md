# 采集资料

当前授权所约束的发放从撤回登记时起计算。设备停止通道以该会话实际配置回执为据。事件复核范围取登记工单与规约许可的交集。已确认接收与未知接收的事实按独立请求保存。最小资料是工单区间内可交付的状态记录。用途失效后允许对既有传输事实核对，但不能重发已失效通道。

每行一个传输封装。 `deliveryId` 标识投递，`receivedAtMs` 是站点接收时刻。原始 `frame` 由 `source`、`boot` 与 `seq` 标识，重传可换投递编号而保留原帧。`observedAtMs` 是来源已知或估计的观察时刻，设备载荷若包含原始 tick 或范围，应以该设备规约解释。两种时间都是场景基准之后的毫秒。区间采用左闭右开，null 代表未报告或尚无终点。

| 消息 | 载荷示例字段 |
| --- | --- |
| `buffered-frame` | `button`、`bytes`、`channel`、`frame`、`point`、`range`、`session`、`state` |
| `consent-given` | `channels`、`purposes`、`session` |
| `consent-withdrawn` | `channels`、`purposes`、`session` |
| `old-delivery` | `frame`、`receipt`、`request`、`sentBytes` |
| `profile-applied` | `channels`、`profile`、`session` |
| `resume-request` | `lastKnownBytes`、`request`、`session` |
| `service-event` | `case`、`channels`、`range`、`session` |
