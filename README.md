# tychat-hub

TYChat 内网聊天服务端（Node ≥ 22.5，零 npm 依赖）：TCP 帧协议、鉴权、频道/私聊、SQLite 存储、
UDP 广播发现、HTTP 文件传输与 XPR-Server 插件内核。

## 目录

| 路径 | 说明 |
|---|---|
| `hub.js` | 连接管理、鉴权、聊天、心跳、文件服务集成 |
| `frame.js` / `proto.js` | 帧编解码、信封与 UUIDv7 |
| `store.js` | SQLite 存储层（`node:sqlite`） |
| `kernel/` | XPR-Server 插件内核：清单、生命周期、事件、管道、信任、进程宿主 |
| `admin.js` / `discovery.js` | 管理控制台命令 / UDP 发现 |
| `test/` | 单元与端到端测试（`test/fixtures/` 为测试夹具） |
| `ServerExPlugin/_sdk/` | 服务端进程外插件 SDK（`definePlugin`） |
| `examples/ServerExPlugin/PingPong/` | 进程外插件示例 |
| `docs/server-plugin-kernel.md` | XPR-Server 内核设计与里程碑 |

协议规范（网络协议、插件契约、文件传输契约）在 protocol 仓：
<https://github.com/TYChat-org/tychat-protocol>。
官方文件传输服务端插件在 `tychat-plugins` 仓（`file-transfer/server/`）。

## 运行

```bash
node hub.js                       # 默认端口 8418 / UDP 发现 47811
node hub.js --port 8418 --invite <邀请码> --name <名称>
```

首次启动的访客/邀请码与数据目录见 `docs/server-plugin-kernel.md`；运行数据（SQLite、`files/`）默认位于
数据目录。管理控制台命令见下方「管理控制台」。

## 管理控制台

在 TYChat-backend 拉起服务端后，直接在这个控制台窗口敲命令（不区分大小写；名字与别名等价）：

- `help`：按分组列出全部命令；`help <命令>` 查看单条命令的用法与示例（例：`help ban`）
- `audit [条数]`：插件越权审计（最近 N 条，默认 20；有 dataDir 时读落盘的 `audit/audit.jsonl`，含轮转历史）
- `status` / `online` / `channels` / `stats`：运行状态与在线信息
- `invite` / `invite new`：查看或重新生成邀请码
- `kick <名字|ID>` / `ban <IP|名字>` / `unban` / `bans`：用户与封禁管理
- `msg [#频道] <文本>`：以系统身份发消息
- `plugins` / `trust <id>` / `untrust <id>`：插件信任管理
- `stop` / `quit` / `exit`：优雅停止（也可 Ctrl+C）

### 插件

- 插件目录：`<Hub 数据目录>/ServerExPlugin/<id>/`（如 `ServerExPlugin/FileTransferServerTool/`）。
- 插件清单 `server-plugin.json`，默认**不信任**，需在控制台 `trust <id>` 并重启后才会启用。
- 能力/权限/事件/管道阶段等契约名见 protocol 仓（当前 XPR-Server 契约版本 1）。

## 测试

```bash
npm test
# 或
node --test --test-isolation=none "test/*.test.js"
```

跨仓集成测试（官方文件传输插件 ↔ 本 Hub）位于伞仓 `tychat` 的 `integration/test/`。

## License

GPL-3.0-or-later，详见 [LICENSE](LICENSE)。
