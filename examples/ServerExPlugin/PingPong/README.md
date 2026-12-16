# PingPong（进程外服务端插件示例）

收到频道里的 `!ping` 后，以系统身份在同一频道回复 `pong`。

## 部署

1. 把本目录整体复制到 Hub 安装目录下的 `ServerExPlugin/PingPong/`
   （与 `ServerExPlugin/_sdk/` 同级；入口里的 `../_sdk/server-plugin.mjs` 依赖这个位置关系）。
2. 重启 Hub。
3. 在 Hub 控制台执行 `trust PingPong` 信任该插件，再重启一次（默认 `trustPolicy=enforce`）。

## 清单要点

- `runtime.type: "process"` —— 独立 Node 子进程，stdio NDJSON JSON-RPC 与内核通信
- `permissions: ["chat.send"]` —— 允许调用 `host.send`
- `subscriptions: ["ChatMessageStored"]` —— 内核按清单自动转发事件
