# XPR-Server 插件内核方案（服务端 · apiVersion 1）

> 状态：**已全部实施（S0–S6，2026-12-16）**
> 适用对象：TYChat Hub（`server/`，Node 24，零 npm 依赖）
> 目标：让服务端能力（文件传输、机器人、审计、传输协议、存储）以插件形式接入，
> 内核保持最小；插件放在 Hub 安装目录下的 `ServerExPlugin/`。
> 与客户端 XPR 的关系：**同一套设计理念，两套独立代码与契约**——不共享 C++ 代码，
> 不要求同名 API，只对齐「清单驱动 / 事件 / 管道 / 能力注册」这几个概念。

---

## 1. 命名

| 项 | 名称 | 说明 |
|---|---|---|
| 框架名 | **XPR-Server**（代码命名空间 `xprs`） | 与客户端 XPR 区分：一个管客户端，一个管 Hub |
| 插件目录 | **`ServerExPlugin/`** | 位于 Hub 安装目录：`<TYChat>/ExPlugin/hub/ServerExPlugin/` |
| 清单文件 | `server-plugin.json` | 与客户端 `plugin.json` 区分，避免误读 |
| 契约版本 | `apiVersion = 1` | 与客户端 XPR 独立演进 |
| 内核代码 | `server/kernel/` | 随 Hub 一起发布，不放在插件目录里 |

为什么目录叫 `ServerExPlugin` 而不是 `ExPlugin`：客户端的 `ExPlugin/`（主程序所在目录）
与 Hub 的 `ServerExPlugin/`（插件安装目录内）角色不同、清单不同，同名会让安装器、
排查路径和文档产生歧义。

---

## 2. 设计原则

1. **内核不认业务**：内核只知道「插件、事件、管道、能力、连接、存储」，
   不认识「文件」「机器人」「命令」。
2. **清单是数据，不是代码**：扫描不执行任何插件代码；加载必须过校验。
3. **一切贡献可撤销**：插件停用/崩溃/卸载后，事件订阅、管道、HTTP 路由、能力声明全部回滚。
4. **事件只描述事实**：发 `chat.message.stored`，不发「请处理敏感词」。
5. **契约先于实现**：清单字段与 HostApi 方法先进文档，再写代码。

---

## 3. 关键决策：运行形态

**服务端插件默认「进程内（in-process）Node 模块」；进程外（process）形态已在 S6 落地（见 §17）。**

| | 进程内（首选） | 进程外（可选） |
|---|---|---|
| 形态 | 内核 `require` 插件 `main.js`，注入 `host` 对象 | 独立 node/任意 exe + stdio JSON-RPC |
| 访问 Hub 能力 | 直接调用 `host.*` | RPC |
| 性能 | 函数调用，零 IPC | 每次调用一次往返 |
| 崩溃影响 | **可能拖垮 Hub**（同步死循环 / 未捕获异常） | 只死自己，内核可重启 |
| 权限隔离 | **做不到**：插件可 `require('fs')` 绕过 | 可以（基于进程/协议） |
| 语言 | 只能 Node/JS | 任意 |

**为什么进程内**：
- Hub 的卖点是「Node 单进程、零依赖、一条命令起服务」，进程外插件会立刻引入进程管理、端口、
  stdio 协议与资源限制四套复杂度。
- 大部分服务端插件（文件传输、机器人、审计）**需要深度访问 Hub 的 Store 与连接表**，
  走 RPC 反而要造一套和客户端 XPR 一样厚的 HostApi，却只有 Hub 一个消费者。
- 服务端插件的信任模型是**管理员信任**（装插件 = 管理员行为），不是用户态沙箱。

**必须写清楚的代价**：
> 进程内插件与 Hub 共享进程和全部权限。`permissions` 在进程内形态下只是**声明与审计**，
> 不是强制边界。要让第三方不可信插件安全运行，必须走进程外形态。

**故障隔离（进程内能做的）**：
- `activate()` 包 `try/catch` + 超时（默认 5s），失败标 `Failed`，不影响其它插件。
- 事件/管道回调同样 `try/catch`；单个回调异常只记录并上报 `plugin.error`。
- 同步死循环**防不住**（Node 单线程无法抢占）——这是进程内形态的固有代价，写进文档与风险表。

---

## 4. 目录布局

```
ExPlugin/hub/                       ← Hub 插件安装目录
├── server/                         ← 现有 Hub 代码
│   ├── hub.js  store.js  files.js …
│   └── kernel/                     ← XPR-Server 内核（随 Hub 发布）
│       ├── index.js                对外入口：createKernel(hub, options)
│       ├── kernel.js               扫描 / 校验 / 加载 / 生命周期
│       ├── manifest.js             server-plugin.json 解析与校验
│       ├── host-api.js             插件可调用的能力对象
│       ├── event-bus.js            事件订阅与派发
│       ├── pipeline.js             inbound / outbound 管道
│       ├── registry.js             能力注册表
│       └── trust.js                清单哈希信任（可选）
├── ServerExPlugin/                 ← 插件目录（仓库根同名，打包进 hub 安装目录）
│   ├── files/                      ← 已迁移的 files 插件（S5）
│   │   ├── server-plugin.json
│   │   ├── main.mjs
│   │   └── file-service.mjs
│   └── <id>/                       ← 其它插件
│       ├── server-plugin.json
│       └── main.js
└── node/node.exe                   ← Hub 自带的 Node 运行时
```

---

## 5. 清单 `server-plugin.json`（apiVersion = 1）

```jsonc
{
  "apiVersion": 1,
  "id": "files",
  "name": "文件传输",
  "version": "1.0.0",
  "description": "为 Hub 提供 HTTP 文件上传/下载（含断点续传）",
  "author": "neolxsky",

  "runtime": {
    "type": "in-process",
    "entry": "main.js",
    "activateTimeoutMs": 5000
  },

  "requires": { "serverApi": 1 },

  "permissions": ["net.listen", "storage.read", "storage.write", "chat.send"],

  "subscriptions": ["user.joined", "user.left", "chat.message.stored"],

  "contributes": {
    "capabilities": ["file.transfer"],
    "pipelines": [{ "stage": "inbound", "priority": 100 }]
  }
}
```

### 5.1 字段规则

| 字段 | 必需 | 规则 |
|---|---|---|
| `apiVersion` | 是 | 整数；`> 1` 拒绝加载并提示升级 Hub |
| `id` | 是 | `[A-Za-z0-9_-]{1,64}`，全局唯一，重复时后扫描者拒绝 |
| `name` / `version` | 是 | 展示用；version 建议 SemVer |
| `runtime.type` | 是 | `in-process`（内核内 `import()`）或 `process`（独立 Node 子进程，见 §17） |
| `runtime.args` | 否 | 仅 `process`：传给子进程的参数数组（字符串） |
| `runtime.entry` | in-process 必需 | 必须是插件目录内的 `.js`/`.cjs`，路径穿越拒绝 |
| `runtime.activateTimeoutMs` | 否 | 默认 5000 |
| `requires.serverApi` | 否 | 默认 1；整数上限比较 |
| `permissions` | 否 | 见 §10；未知权限名忽略并记警告 |
| `subscriptions` | 否 | 事件主题数组，未知名忽略 |
| `contributes.capabilities` | 否 | 能力名数组 |
| `contributes.pipelines` | 否 | `{stage, priority}`，stage ∈ `inbound` / `outbound` |

---

## 6. 内核模块划分

| 模块 | 职责 | 不做什么 |
|---|---|---|
| `kernel.js` | 扫描 `ServerExPlugin/`、校验、按依赖顺序加载、`activate/deactivate`、状态机、错误隔离 | 不认识具体业务 |
| `manifest.js` | 解析与校验清单、路径穿越防护、兼容未知字段 | 不执行插件代码 |
| `host-api.js` | 构造注入给插件的 `host` 对象：事件、管道、发送、Store 受限访问、HTTP 路由、日志 | 不直接暴露内部私有字段 |
| `event-bus.js` | 主题 → 订阅者；异步投递队列；单回调异常隔离 | 不关心 payload 内容 |
| `pipeline.js` | 按 priority 顺序询问参与插件；`pass` / `drop` / `replace`；总预算超时按 `pass` | 不做业务判断 |
| `registry.js` | 能力名 → 提供者；`capabilities()` 供诊断/UI | 不做权限校验 |
| `trust.js` | 首次启用 / 清单变化时要求管理员确认（可选，S4） | 不是安全沙箱 |

---

## 7. 生命周期

```
Discovered → Validated → Armed → Starting ──activate()──▶ Active
                                     │                       │
                                     │ 抛错/超时              │ deactivate()
                                     ▼                       ▼
                                  Failed                  Stopped
```

- `activate(host)` 返回 Promise；内核 `await` 并计超时。
- `deactivate()` 同样有超时（默认 3s）；超时后强制标记 `Stopped` 并记日志。
- 卸载/禁用：先 `deactivate`，再撤销其事件订阅、管道、能力、HTTP 路由。
- 依赖：`requires.plugins`（S4 起）——缺失则停在 `Armed`，不阻塞其它插件。
- 状态变化经 `kernel.onState(id, fn)` 暴露给 Hub 日志与管理命令。

---

## 8. 事件主题（服务端 v1）

命名 `domain.object.verb`；payload 使用 Hub 内部的消息/用户/频道结构（**白名单投影**，
不是直接透传 store 行——客户端 XPR 的教训）。

| topic | 时机 | payload |
|---|---|---|
| `server.ready` | Hub 监听就绪 | `{port, serverId, name}` |
| `server.stopping` | 收到关闭信号 | `{reason}` |
| `conn.opened` | TCP 接入（未鉴权） | `{ip}` |
| `conn.closed` | 连接断开 | `{userId?}` |
| `user.joined` | 鉴权成功进入 | `{userId, name}` |
| `user.left` | 用户离线 | `{userId}` |
| `presence.changed` | 在线名单变化 | `{users:[{id,name,online}]}` |
| `chat.message.inbound` | 收到 chat.send（校验前） | `{id, from, to, body}` |
| `chat.message.stored` | **落库后** | 消息记录（含 `seq`） |
| `chat.message.broadcast` | 广播前 | 同上（可被 outbound 管道改写） |
| `file.uploaded` | 文件入库 | `{id, name, size, sha256}` |
| `file.deleted` | 文件删除 | `{id}` |
| `plugin.error` | 任意插件故障 | `{pluginId, message}` |

**派发规则**：异步投递（`setImmediate` 入队），单回调异常不打断其它订阅者；
未订阅的主题不派发；插件 `Stopped` 后自动退订。

**S3 实现状态（2026-12-16）**：已由 Hub 发布的事件——`server.ready`、`server.stopping`、`user.joined`、`user.left`、`presence.changed`、`chat.message.stored`、`chat.message.broadcast`。
暂未发布：`conn.opened` / `conn.closed`、`chat.message.inbound`（落库前）、`file.uploaded` / `file.deleted`（文件服务尚未迁成插件）、`plugin.error`。

---

## 9. 管道（服务端）

消息处理路径（对应 `hub.js` 的 `#onChatSend`）：

```
收到 chat.send
  → 校验（空消息 / 超长 / 目标存在）
  → 【inbound 管道】 ← 插件：敏感词 / 命令解析 / 机器人触发
  → 落库（store.appendMessage）
  → emit chat.message.stored
  → 【outbound 管道】 ← 插件：打标签 / 改写（可选）
  → 扇出（#deliverToChannel）
```

- 结果：`pass` / `drop` / `replace`；drop 时给发送方回对应错误码。
- **预算**：整条管道默认 50 ms（比客户端 120 ms 更紧——服务端是高并发路径）。
  进程内插件是同步函数，超时检测只能在步骤之间做（步进式计时），
  单个同步回调卡住仍会拖慢事件循环——写进风险表。
- 管道只允许**已 Active 且声明了 `pipelines`** 的插件参与；按 priority 升序。

---

## 10. 权限（进程内形态：声明 + 审计）

| 权限 | 含义 |
|---|---|
| `net.listen` | 在 Hub 进程内开监听端口（文件插件需要） |
| `net.connect` | 主动外连 |
| `storage.read` | 读 Store（频道、用户、消息） |
| `storage.write` | 写 Store（含自行建表） |
| `chat.send` | 以插件/系统身份发消息 |
| `admin.kick` / `admin.ban` | 管理操作 |
| `config.read` / `config.write` | 读写 Hub 配置 |
| `file.read` / `file.write` | 读写文件存储目录 |

- 权限在清单里**声明**；内核在调用 HostApi 时**检查**并记录越权尝试（`kernel.auditLog()` + `audit` 事件）。
- 进程内无法阻止插件直接 `require('node:fs')`——权限是**审计与事故排查**，不是安全边界。
- 首次加载 / 清单变化：`trust.js` 记录清单哈希并要求管理员确认（S4）。
  - `trustPolicy` 三档：`enforce`（默认，未信任拒绝激活）、`warn`（只警告）、`off`（不检查，测试用）。
  - 管理员用控制台命令 `plugins` 查看状态、`trust <id>` 确认当前清单、`untrust <id>` 撤销。信任记录在 `ServerExPlugin/.trusted/<id>.json`。

---

## 11. HostApi（插件 `activate(host)` 拿到的对象）

```js
// 生命周期
host.onReady(fn)            // Hub 已开始监听
host.onShutdown(fn)         // Hub 正在关闭
host.log.info/warn/error    // 写入 Hub 日志（带 pluginId 前缀）

// 事件
host.on(topic, fn)          // 需在清单 subscriptions 声明
host.off(topic, fn)

// 管道
host.onPipeline(stage, fn)  // fn(message) → {action, message?}；需在清单声明

// 发送（以插件身份）
host.send(channelId, text)  // 系统消息/插件消息
host.sendTo(userId, env)    // 定向
host.broadcast(env)         // 扇出

// 受限 Store 访问（不是原始 SQL）
host.store.getChannel(id)
host.store.getUser(id)
host.store.listMembers(channelId)
host.store.listChannels()
host.store.appendMessage(record)   // 需要 chat.send 权限

// HTTP 路由（文件插件用）
host.http.route(method, path, handler)   // 由内核委托给 Hub 的 HTTP 服务
host.http.port

// 配置与信息
host.config.get(key) / set(key, value)
host.info()                 // {serverId, port, name, onlineCount}
host.capabilities()         // 当前已注册能力
```

**边界原则**：`host.store` 只暴露语义化方法，**不给 `DatabaseSync` 实例**——插件不能
直接跑 SQL 改表（防止绕过内核与破坏 schema）；确有需要时走 `storage.write` 权限 +
内核提供的 `host.store.ensureTable()` 之类的受限入口。

---

## 12. 与客户端 XPR 的对照

| 概念 | 客户端 XPR | 服务端 XPR-Server |
|---|---|---|
| 插件目录 | `ExPlugin/` | `ServerExPlugin/` |
| 清单 | `plugin.json` | `server-plugin.json` |
| 运行形态 | 进程外为主 + 内置 | **进程内为主** + 进程外（预留） |
| 宿主入口 | `Kernel` 类（C++） | `createKernel(hub, options)` |
| 事件 | 13 个主题 | 13 个主题（§8） |
| 管道 | outbound 为主 | inbound + outbound |
| 权限 | 用户授权（fail-closed） | 管理员信任（声明 + 审计） |
| 信任记录 | `plugins/trusted/<id>` | `ServerExPlugin/.trusted/<id>` |

---

## 13. 迁移试点：文件传输（files）

`files.js` 是第一个候选服务端插件，也是最复杂的一个——它验证 HostApi 够不够用：

| files 现在需要 | 对应 XPR-Server 能力 |
|---|---|
| `FileService` HTTP 服务（独立端口） | `host.http.route()` 或自行 `net.listen` |
| token 签发/撤销（依赖 Hub 登录态） | `host.auth.issueToken(userId)` / `revokeToken`（需 S3 提供） |
| auth.ok 下发 `file_port`/`file_token` | Hub 向插件查询 `host.info().filePort` 或插件注册「认证附加字段」 |
| 文件元数据入库 | `host.store` 文件相关方法 |
| 断开连接时撤销 token | 订阅 `user.left` / `conn.closed` |

**S5 已完成（2026-12-16）**：`server/files.js` 已移为 `ServerExPlugin/files/file-service.mjs`，
入口 `main.mjs` 在 `activate(host)` 登记 `file.transfer` 能力实现（`provide`），Hub 在
`hub.start()` 后调 `provider.start(httpPort, { maxSize })` 启动 HTTP；`auth.ok` 的
`file_port`/`file_token`/`max_file_size` 字段名不变，客户端零改动。
注意：默认 `trustPolicy = 'enforce'`，首次启动需要在控制台执行 `trust files` 才启用文件服务。

---

## 14. 里程碑（S 系列）

| 阶段 | 内容 | 验收 |
|---|---|---|
| **S0** ✅ | 清单解析 + 扫描 + 校验 + 拒绝记录（不加载） | 空目录/坏 JSON/缺字段/路径穿越 全部拒绝且不影响 Hub。**已完成 2026-12-16**：`server/kernel/{manifest,kernel,index}.js`，`kernel.test.js` 16 项 |
| **S1** ✅ | 进程内加载器：`activate`/`deactivate`、超时、状态机、错误隔离、日志 | 一个抛异常的插件不影响其它插件；Hub 不崩。**已完成 2026-12-16**：`activate/deactivate/activateAll/stopAll` + 最小 host + 状态事件，`kernel-lifecycle.test.js` 11 项 |
| **S2** ✅ | HostApi 核心：`log`、`send`、受限 `store` 查询、`config` + 权限强制 | 插件能发系统消息、读频道列表。**已完成 2026-12-16**：`host.info/send/store.*/config.get|set`；缺权限抛 `PermissionError`（`code=PERMISSION_DENIED`）；`kernel-host-api.test.js` 10 项。**`sendTo` 未做**——Hub 尚无公开的定向发送接口，留待 S3 |
| **S3** ✅ | EventBus + 管道（inbound/outbound，预算、drop/replace） | 一个"!ping → pong"服务端机器人插件跑通。**已完成 2026-12-16**：`event-bus.js` / `pipeline.js`；`host.on/off/onPipeline`（未声明即抛错）；`hub.js` 的 `#onChatSend` 接入 inbound/outbound 管道并改 async + 串行队列；已发布事件见下 |
| **S4** ✅ | 能力注册表 + 权限审计 + 清单哈希信任 + 依赖检查 | 未授权调用被打日志；清单变更要求重新确认。**已完成 2026-12-16**：`registry.js`、`trust.js`；`trustPolicy`（`enforce` 默认 / `warn` / `off`）；`requires.plugins` 拓扑排序与环检测；审计 `auditLog()` + `audit` 事件；控制台 `plugins/trust/untrust`；`kernel-s4.test.js` 11 项 |
| **S5** ✅ | 把 `files.js` 迁成 `files` 插件；`auth.ok` 字段保持兼容 | 断点续传、token 撤销、多客户端并发仍通过现有测试。**已完成 2026-12-16**：`server/files.js` → `ServerExPlugin/files/`（清单 + `main.mjs` + `file-service.mjs`）；HostApi 增 `host.provide(name, impl)`、`host.info().dataDir`、`host.store.addFile`（`storage.write`）；Hub 改为 `kernel.capability('file.transfer')` 取提供者；`package.ps1` 补打包 `kernel/` 与 `ServerExPlugin/`；`kernel-files-plugin.test.js` 3 项 |
| **S6** ✅ | 进程外插件形态（stdio JSON-RPC，对齐客户端 XPR 协议） | 一个独立 node 进程插件能收发事件。**已完成 2026-12-16**：`process-host.js`（spawn + NDJSON JSON-RPC + 超时/崩溃回收）；清单支持 `runtime.type: process` 与 `args`；内核按清单自动订阅事件并转发、管道走 RPC、`host.call` 白名单；SDK `ServerExPlugin/_sdk/server-plugin.mjs`；示例 `examples/ServerExPlugin/pingpong/`；`kernel-process.test.js` 7 项 |

---

## 15. 风险与不做的事

| 风险 | 说明 | 缓解 |
|---|---|---|
| **同步死循环拖死 Hub** | 进程内无抢占，Node 单线程 | 文档声明；异常捕获；需要隔离时改用 `runtime.type: process`（进程外） |
| **插件绕过 HostApi** | 可 `require('fs')`/`node:sqlite` | 权限仅审计；装插件 = 管理员信任 |
| **Store schema 被改坏** | 插件自行建表/改表 | HostApi 不暴露 DB 对象；留 `ensureTable` 受限入口 |
| **管道占用事件循环** | 同步回调在消息热路径上 | 50ms 预算 + 步进检测；禁止在管道内做 IO |
| **文件插件迁移回归** | 客户端 `auth.ok` 字段与 token 生命周期 | 保持字段名；断开撤销 token 必须有测试 |

**v1 不做**：热重载、插件市场、签名校验、细粒度资源配额。

---

## 16. 已拍板的决定（2026-12-16）

1. **目录**：`ServerExPlugin/` 放在 `ExPlugin/hub/` 下（即 Hub 安装目录内）。
2. **运行形态**：接受「进程内 = 管理员信任、不做沙箱」；`permissions` 仅对 HostApi 调用强制。
3. **迁移时机**：**先建内核（S0–S4），再把 `files.js` 迁成 `files` 插件（S5）**。
4. **权限强制**：v1 就强制——仅对 HostApi 调用强制，不对直接 `require('node:fs')` 等原生模块强制。

---

## 17. 进程外插件（S6，已实现 2026-12-16）

清单 `runtime.type: "process"`，`runtime.entry` 是入口脚本（内核用当前 Node 运行时启动），可选 `runtime.args`。

协议：stdio 上 **NDJSON 的 JSON-RPC 2.0**（一行一条）。

| 方向 | 方法 | 说明 |
|---|---|---|
| 内核 → 插件 | `hello` | 携带 `{apiVersion, pluginId, name, version, subscriptions, pipelines}`；插件回 `{apiVersion}` |
| 内核 → 插件 | `activate` | 生命周期入口；插件抛错/超时 → Failed |
| 内核 → 插件 | `deactivate` | 优雅停用；随后内核关 stdin，超时 kill |
| 内核 → 插件 | `pipeline` | `{stage, message}` → `{action, message?}` |
| 插件 → 内核 | `host.call` | `{method, args}`，白名单方法：`log.*` / `info` / `send` / `capabilities` / `store.*` / `config.*`；回 `result` 或 `error` |
| 内核 → 插件（通知） | `event` | `{topic, payload}`；按清单 `subscriptions` 自动订阅转发（无需插件再调 `host.on`） |

约束与边界：

- 进程插件**不能**注册能力实现对象（`provide` 不在 `host.call` 白名单里）；`contributes.capabilities` 只做声明。
- 管道走 RPC 往返；Hub 的 inbound/outbound 预算默认 50ms，进程往返超时按 `pass` 放行（这是预算设计的一部分，不是故障）。
- 插件进程崩溃 / 退出 → 状态 `Failed`，事件订阅、管道、能力全部撤销。
- SDK：`ServerExPlugin/_sdk/server-plugin.mjs` 的 `definePlugin({ activate, deactivate })`，`host` 是 RPC 代理（`host.on` / `host.onPipeline` 在本地登记，转发由内核按清单执行）。
- 示例：`examples/ServerExPlugin/pingpong/`；复制到 `ServerExPlugin/pingpong/` 后重启 Hub，执行 `trust pingpong` 启用。
