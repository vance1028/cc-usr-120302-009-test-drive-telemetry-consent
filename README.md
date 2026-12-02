# 试驾车遥测的采集授权与证据交付

模拟采集配置、顾客确认和复核事实。定位是虚构平面坐标，场景和人员均为合成标识，权限口径仅适用于本项目演练。

本地资料使用 Node.js 22 或更新版本，无第三方依赖。

- `npm run check` 检视默认采集文件的消息类型与数量，可传入另一个 NDJSON 文件。
- `npm test` 运行输入资料测试。

`fixtures/profiles.json` 保存合成档案和规则，`fixtures/capture.ndjson` 记录采集原件。字段约定见 [采集资料](docs/capture.md)。
