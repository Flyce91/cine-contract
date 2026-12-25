# 影契 · AI 助手（已下线）

2026-12-15 按 Libin 要求下线：暂时不做，没啥用。

处置方式：
- `ai-hook.js` 清空成空模块（容器仍带 NODE_OPTIONS 指向它，删文件会让 Node 启动即崩）；
- 删除 `ai.html`、`ai-config.json`（配置里含网关 Key，一并撤掉）；
- 不再有任何请求发往模型网关，`/ai` 由主程序返回 404，页面右下角浮标不再出现。

彻底拔依赖：重建 cine-contract 容器时去掉 `NODE_OPTIONS=--require /app/deploy/ai-hook.js`，再删 `ai-hook.js`。
