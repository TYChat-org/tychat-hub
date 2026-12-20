# XPR-Server 插件内核方案（服务端 · apiVersion 1）

> 状态：**已实施 S0–S6（2026-12-16，含评审修复）** + 2026-12-20 增量（`host.schedule`、审计落盘/`audit`、资源配额与熔断）；§11 中旧 🧭 规划项均以实现为准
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
4. **事件只描述事实**：发 `ChatMessageStored`，不发「请处理敏感词」。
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
- 事件/管道回调同样 `try/catch`；单个回调异常只记录并上报 `PluginError`。
- 同步死循环**防不住**（Node 单线程无法抢占）——这是进程内形态的固有代价，写进文档与风险表。

---

## 4. 目录布局

```
ExPlugin/hub/                       ← Hub 插件安装目录
├── server/                         ← 现有 Hub 代码
│   ├── hub.js  store.js  admin.js …
│   └── kernel/                     ← XPR-Server 内核（随 Hub 发布）
│       ├── index.js                对外导出（ServerKernel / ProcessHost 等）
│       ├── kernel.js               扫描 / 校验 / 加载 / 生命周期 / HostApi 构造
│       ├── manifest.js             server-plugin.json 解析、校验与目录指纹
│       ├── event-bus.js            事件订阅与派发（异步异常隔离 + 克隆隔离）
│       ├── pipeline.js             Inbound / Outbound 管道（克隆隔离）
│       ├── registry.js             能力注册表（provide 冲突拒绝）
│       ├── trust.js                信任记录（目录指纹，原子写）
│       └── process-host.js         进程外插件宿主（S6，stdio JSON-RPC）
├── ServerExPlugin/                 ← 插件目录（仓库根同名，打包进 hub 安装目录）
│   ├── _sdk/server-plugin.mjs     进程外插件 SDK（下划线开头 = 内部目录，不扫描）
│   ├── FileTransferServerTool/     ← 服务端文件传输工具插件（S5 迁入，后改名；提供 FileTransfer）
│   │   ├── server-plugin.json
│   │   ├── main.mjs
│   │   └── file-service.mjs
│   └── <id>/                       ← 其它插件
│       ├── server-plugin.json
│       └── main.mjs                ← 或 main.js / main.cjs
└── node/node.exe                   ← Hub 自带的 Node 运行时
```

---

## 5. 清单 `server-plugin.json`（apiVersion = 1）

```jsonc
{
  "apiVersion": 1,
  "id": "FileTransferServerTool",
  "name": "文件传输服务端工具",
  "version": "1.0.0",
  "description": "为 Hub 提供 HTTP 文件上传/下载（含断点续传）",
  "author": "neolxsky",

  "runtime": {
    "type": "in-process",
    "entry": "main.js",
    "activateTimeoutMs": 5000
  },

  "requires": { "serverApi": 1 },

  "permissions": ["NetListen", "StorageRead", "StorageWrite", "chat.send"],

  "subscriptions": ["UserJoined", "UserLeft", "ChatMessageStored"],

  "contributes": {
    "capabilities": ["FileTransfer"],
    "pipelines": [{ "stage": "Inbound", "priority": 100 }]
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
| `runtime.entry` | 是 | 插件目录内已存在的文件；`.mjs` / `.js` / `.cjs` 均可（内核用 `import()` 加载，ESM 命名导出与 CJS `module.exports` 都支持）；路径穿越拒绝 |
| `runtime.activateTimeoutMs` | 否 | 默认 5000 |
| `requires.serverApi` | 否 | 默认 1；整数上限比较 |
| `permissions` | 否 | 见 §10；未知权限名忽略并记警告 |
| `subscriptions` | 否 | 事件主题数组，未知名忽略 |
| `contributes.capabilities` | 否 | 能力名数组 |
| `contributes.pipelines` | 否 | `{stage, priority}`，stage ∈ `Inbound` / `Outbound` |
| `contributes.configuration` | 否 | 配置 schema：`{ fields: [{ key, type, title?, description?, options?, default?, secret? }] }`；`type` ∈ `string`/`text`/`int`/`bool`/`enum`；key 规则 `[A-Za-z0-9._:-]{1,128}`；非法/重复字段告警并忽略（与客户端 `contributes.configuration` 同约定） |

---

## 6. 内核模块划分

| 模块 | 职责 | 不做什么 |
|---|---|---|
| `kernel.js` | 扫描 `ServerExPlugin/`、校验、按依赖拓扑激活、`activate/deactivate`（串行锁 + generation 守卫）、状态机、错误隔离、构造 `host` 对象 | 不认识具体业务 |
| `manifest.js` | 解析与校验清单、路径穿越防护、兼容未知字段、**目录指纹**（清单 + 全部代码文件） | 不执行插件代码 |
| `event-bus.js` | 主题 → 订阅者；异步入队；同步/异步异常隔离并上报；payload 克隆隔离；队列满丢弃计数 + 警告 | 不关心 payload 内容 |
| `pipeline.js` | 按 priority 顺序询问参与插件；`pass` / `drop` / `replace`；总预算超时按 `pass`；入参按插件克隆 | 不做业务判断 |
| `registry.js` | 能力名 → 提供者与实现对象；`provide` 冲突拒绝；`capabilities()` 供诊断/UI | 不做权限校验 |
| `trust.js` | 首次启用 / 目录指纹变化时要求管理员确认；记录原子写 | 不是安全沙箱 |
| `process-host.js` | 进程外插件宿主：spawn + stdio NDJSON JSON-RPC；cwd=插件目录、env 白名单、stdout 行上限、崩溃回收 | 不做权限校验 |

> 说明：`host` 对象由 `kernel.js` 的 `#createHost()` 构造；没有单独的 `host-api.js` 模块（早期设计稿里的文件名）。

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
- **串行锁**：同一插件的 `activate`/`deactivate` 排队执行，并发调用不会重入。
- **generation 守卫**：每次激活/停用 generation +1；旧 `host` 的 `provide/on/onPipeline/send/store.*/config.*` 调用抛 `CONTEXT_STALE`。
- **依赖级联**：停用被依赖插件时，先级联停用依赖它的插件；`stopAll()` 按拓扑逆序停用（先依赖者、后被依赖者）。
- **scan 安全约束**：有插件运行时 `scan()` 会拒绝，需先 `stopAll()` 或 `scan({ force: true })`。
- 状态变化经 `kernel.onState(id, fn)` 暴露给 Hub 日志与管理命令。

---

## 8. 事件主题（服务端 v1）

命名 `domain.object.verb`；payload 使用 Hub 内部的消息/用户/频道结构（**白名单投影**，
不是直接透传 store 行——客户端 XPR 的教训）。

| topic | 时机 | payload |
|---|---|---|
| `ServerReady` | Hub 监听就绪 | `{port, serverId, name}` |
| `ServerStopping` | 收到关闭信号 | `{reason}` |
| `ConnOpened` | TCP 接入（未鉴权） | `{ip}` |
| `ConnClosed` | 连接断开 | `{userId?}` |
| `UserJoined` | 鉴权成功进入 | `{userId, name}` |
| `UserLeft` | 用户离线 | `{userId}` |
| `PresenceChanged` | 在线名单变化 | `{users:[{id,name,online}]}` |
| `ChatMessageInbound` | 收到 chat.send（校验前） | `{id, from, to, body}` |
| `ChatMessageStored` | **落库后** | 消息记录（含 `seq`） |
| `ChatMessageBroadcast` | 广播前 | 同上（可被 Outbound 管道改写） |
| `FileUploaded` | 文件入库 | `{id, name, size, sha256}` |
| `FileDeleted` | 文件删除 | `{id}` |
| `PluginError` | 任意插件故障 | `{pluginId, message}` |

**派发规则**：异步投递（`setImmediate` 入队），单回调异常不打断其它订阅者；
未订阅的主题不派发；插件 `Stopped` 后自动退订。

**实现状态（2026-12-17）**：13 个事件均已发布。`ServerReady`、`ServerStopping`、`UserJoined`、`UserLeft`、`PresenceChanged`、`ChatMessageStored`、`ChatMessageBroadcast` 由 Hub 发布；`ConnOpened`、`ConnClosed`、`ChatMessageInbound` 由 Hub 在连接/消息接入处发布；`FileUploaded`、`FileDeleted` 由内核在 `host.store.addFile` / `host.store.removeFile` 时发布；`PluginError` 由内核在插件/管道/事件回调故障时发布。

---

## 9. 管道（服务端）

消息处理路径（对应 `hub.js` 的 `#onChatSend`）：

```
收到 chat.send
  → 校验（空消息 / 超长 / 目标存在）
  → 【Inbound 管道】 ← 插件：敏感词 / 命令解析 / 机器人触发
  → 落库（store.appendMessage）
  → emit ChatMessageStored
  → 【Outbound 管道】 ← 插件：打标签 / 改写（可选）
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
| `NetListen` | 在 Hub 进程内开监听端口（文件插件需要） |
| `NetConnect` | 主动外连 |
| `StorageRead` | 读 Store（频道、用户、消息） |
| `StorageWrite` | 写 Store（含自行建表） |
| `ChatSend` | 以插件/系统身份发消息 |
| `AdminKick` / `AdminBan` | 管理操作 |
| `ConfigRead` / `ConfigWrite` | 读写 Hub 配置 |
| `FileRead` / `FileWrite` | 读写文件存储目录 |

- 权限在清单里**声明**；内核在调用 HostApi 时**检查**并记录越权尝试（`kernel.auditLog()` + `audit` 事件）。
- 进程内无法阻止插件直接 `require('node:fs')`——权限是**审计与事故排查**，不是安全边界。
- 首次加载 / 清单变化：`trust.js` 记录清单哈希并要求管理员确认（S4）。
  - `trustPolicy` 三档：`enforce`（默认，未信任拒绝激活）、`warn`（只警告）、`off`（不检查，测试用）。
  - 管理员用控制台命令 `plugins` 查看状态、`trust <id>` 确认当前清单、`untrust <id>` 撤销。信任记录在 `ServerExPlugin/.trusted/<id>.json`。

---

## 11. HostApi（插件 `activate(host)` 拿到的对象）

> 图例：**✅ 已实现**（S0–S6 及后续增量）；旧 🧭 规划标记已过时（相关 HostApi 已实现）。

```js
// ✅ 身份、日志与信息
host.plugin                 // { id, name, version }
host.log.info/warn/error/debug
host.info()                 // { serverId, port, name, onlineCount, dataDir }

// ✅ 生命周期（进程内）：插件导出 activate(host) / deactivate()
//    进程外：内核发 Hello → Activate 请求 → Deactivate 请求（见 §17）

// ✅ 事件（需在清单 subscriptions 声明）
host.on(topic, fn)          // fn 可以 async；reject 被捕获并上报 PluginError
host.off(topic)

// ✅ 管道（需在清单 contributes.pipelines 声明）
host.onPipeline(stage, fn)  // fn(message) → { action, message? }；message 是克隆副本

// ✅ 能力
host.provide(name, impl)    // 需在清单 contributes.capabilities 声明；同一能力只允许一个提供者
host.capabilities()         // [{ name, providers }]

// ✅ 发送（需要 ChatSend 权限）
host.send(channelId, text)  // 以 system 身份发消息并广播

// ✅ 受限 Store 访问（不是原始 SQL，不暴露 DatabaseSync）
host.store.getChannel(id)
host.store.getUser(id)
host.store.listMembers(channelId)
host.store.listMemberDetails(channelId)
host.store.listChannels()
host.store.listUserChannels(userId)
host.store.getFile(fileId)
host.store.addFile(record)     // 需要 StorageWrite 权限；入库后发布 FileUploaded
host.store.removeFile(fileId)  // 需要 StorageWrite 权限；删除后发布 FileDeleted；返回是否删到一条记录

// ✅ 插件私有配置（ServerExPlugin/.config/<id>.json，原子写）
host.config.get(key) / set(key, value)   // 需要 ConfigRead / ConfigWrite；按清单 contributes.configuration 校验类型/枚举；未设置且声明 default 时 get 返回默认值
host.config.template()                    // 需要 ConfigRead；按 schema 生成配置模板（default 优先，否则 string->'' / int->0 / bool->false / enum->首个选项）

// 生命周期：用事件 ServerReady / ServerStopping 替代 onReady/onShutdown（不单独提供）
// ✅ P0 补齐（2026-12-19）
host.sendTo(userId, env)                  // 需要 ChatSend；返回送达连接数；env 为协议信封（缺省 from=server / to=userId）
host.broadcast(env)                       // 需要 ChatSend；向所有已认证连接发送；返回送达连接数
host.store.appendMessage(record)          // 需要 StorageWrite；按协议落库（不自动广播）：{ id?, channel, text | body?, sender?, kind?, ts?, via? }
host.store.ensureTable(name, columns)     // 需要 StorageWrite；表名必须以 plugin_ 开头（[a-z][a-z0-9_]{0,48}）；列 [{name,type}] ∈ TEXT/INTEGER/REAL/BLOB，≤32 列
host.http.route(method, path, handler)    // 需要 NetListen；仅进程内插件（handler 是函数）；路由统一鉴权：x-xpr-token 或 Authorization: Bearer <token>
host.http.port / host.http.token          // 懒启动，仅监听 127.0.0.1 的随机端口；await host.http.ready() 取端口
```

**边界原则**：`host.store` 只暴露语义化方法，**不给 `DatabaseSync` 实例**——插件不能
直接跑 SQL 改表（防止绕过内核与破坏 schema）。

**进程外 HostCall 白名单**新增 `SendTo`、`Broadcast`、`StoreAppendMessage`、`StoreEnsureTable`、`HttpPort`、`HttpToken`；`HttpRoute` 不支持进程外（handler 不能跨进程传递；需要 HTTP 的进程外插件请自行 `NetListen` 起服务）。

**激活上下文守卫**：`host` 与某一次激活（generation）绑定。activate 超时/失败/停用，
或已开始新一代激活后，旧 host 的 `provide/on/off/onPipeline/send/store.*/config.*`
调用一律抛 `CONTEXT_STALE`，迟到的副作用不会写回内核。

---

## 12. 与客户端 XPR 的对照

| 概念 | 客户端 XPR | 服务端 XPR-Server |
|---|---|---|
| 插件目录 | `ExPlugin/` | `ServerExPlugin/` |
| 清单 | `plugin.json` | `server-plugin.json` |
| 运行形态 | 进程外为主 + 内置 | **进程内为主** + 进程外（S6 已实现） |
| 宿主入口 | `Kernel` 类（C++） | `createKernel(hub, options)` |
| 事件 | 13 个主题 | 13 个主题（§8） |
| 管道 | Outbound 为主 | Inbound + Outbound |
| 权限 | 用户授权（fail-closed） | 管理员信任（声明 + 审计） |
| 信任记录 | `plugins/trusted/<id>` | `ServerExPlugin/.trusted/<id>` |

---

## 13. 迁移试点：文件传输（files）

`files.js` 是第一个候选服务端插件，也是最复杂的一个——它验证 HostApi 够不够用：

| files 现在需要 | 对应 XPR-Server 能力 |
|---|---|
| `FileService` HTTP 服务（独立端口） | `host.http.route()` 或自行 `NetListen` |
| token 签发/撤销（依赖 Hub 登录态） | `host.auth.issueToken(userId)` / `revokeToken`（需 S3 提供） |
| auth.ok 下发 `file_port`/`file_token` | Hub 向插件查询 `host.info().filePort` 或插件注册「认证附加字段」 |
| 文件元数据入库 | `host.store` 文件相关方法 |
| 断开连接时撤销 token | 订阅 `UserLeft` / `ConnClosed` |

**S5 已完成（2026-12-16），随后插件改名为 `FileTransferServerTool`（能力名仍 `FileTransfer`）**：`server/files.js` 已移为 `ServerExPlugin/FileTransferServerTool/file-service.mjs`，
入口 `main.mjs` 在 `activate(host)` 登记 `FileTransfer` 能力实现（`provide`），Hub 在
`hub.start()` 后调 `provider.start(httpPort, { maxSize })` 启动 HTTP；`auth.ok` 的
`file_port`/`file_token`/`max_file_size` 字段名不变，客户端零改动。
注意：默认 `trustPolicy = 'enforce'`，首次启动需要在控制台执行 `trust FileTransferServerTool` 才启用文件服务（旧名 `files` 已改）。

---

## 14. 里程碑（S 系列）

| 阶段 | 内容 | 验收 |
|---|---|---|
| **S0** ✅ | 清单解析 + 扫描 + 校验 + 拒绝记录（不加载） | 空目录/坏 JSON/缺字段/路径穿越 全部拒绝且不影响 Hub。**已完成 2026-12-16**：`server/kernel/{manifest,kernel,index}.js`，`kernel.test.js` 16 项 |
| **S1** ✅ | 进程内加载器：`activate`/`deactivate`、超时、状态机、错误隔离、日志 | 一个抛异常的插件不影响其它插件；Hub 不崩。**已完成 2026-12-16**：`activate/deactivate/activateAll/stopAll` + 最小 host + 状态事件，`kernel-lifecycle.test.js` 11 项 |
| **S2** ✅ | HostApi 核心：`log`、`send`、受限 `store` 查询、`config` + 权限强制 | 插件能发系统消息、读频道列表。**已完成 2026-12-16**：`host.info/send/store.*/config.get|set`；缺权限抛 `PermissionError`（`code=PERMISSION_DENIED`）；`kernel-host-api.test.js` 10 项（`sendTo` 已在 S3 补齐，2026-12-20 又补了 `sendTo/broadcast` 的 Hub 接口） |
| **S3** ✅ | EventBus + 管道（Inbound/Outbound，预算、drop/replace） | 一个"!ping → pong"服务端机器人插件跑通。**已完成 2026-12-16**：`event-bus.js` / `pipeline.js`；`host.on/off/onPipeline`（未声明即抛错）；`hub.js` 的 `#onChatSend` 接入 Inbound/Outbound 管道并改 async + 串行队列；已发布事件见下 |
| **S4** ✅ | 能力注册表 + 权限审计 + 清单哈希信任 + 依赖检查 | 未授权调用被打日志；清单变更要求重新确认。**已完成 2026-12-16**：`registry.js`、`trust.js`；`trustPolicy`（`enforce` 默认 / `warn` / `off`）；`requires.plugins` 拓扑排序与环检测；审计 `auditLog()` + `audit` 事件；控制台 `plugins/trust/untrust`；`kernel-s4.test.js` 11 项 |
| **S5** ✅ | 把 `files.js` 迁成 `files` 插件；`auth.ok` 字段保持兼容 | 断点续传、token 撤销、多客户端并发仍通过现有测试。**已完成 2026-12-16**：`server/files.js` → `ServerExPlugin/FileTransferServerTool/`（清单 + `main.mjs` + `file-service.mjs`）；HostApi 增 `host.provide(name, impl)`、`host.info().dataDir`、`host.store.addFile`（`StorageWrite`）；Hub 改为 `kernel.capability('FileTransfer')` 取提供者；`package.ps1` 补打包 `kernel/` 与 `ServerExPlugin/`；`ServerExPlugin/FileTransferServerTool/test/kernel-plugin.test.js` 3 项 |
| **S6** ✅ | 进程外插件形态（stdio JSON-RPC，对齐客户端 XPR 协议） | 一个独立 node 进程插件能收发事件。**已完成 2026-12-16**：`process-host.js`（spawn + NDJSON JSON-RPC + 超时/崩溃回收）；清单支持 `runtime.type: process` 与 `args`；内核按清单自动订阅事件并转发、管道走 RPC、`HostCall` 白名单；SDK `ServerExPlugin/_sdk/server-plugin.mjs`；示例 `examples/ServerExPlugin/PingPong/`；`kernel-process.test.js` 7 项 |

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
| 插件 → 内核 | `HostCall` | `{method, args}`，白名单方法：`log.*` / `info` / `send` / `capabilities` / `store.*` / `config.*`；回 `result` 或 `error` |
| 内核 → 插件（通知） | `event` | `{topic, payload}`；按清单 `subscriptions` 自动订阅转发（无需插件再调 `host.on`） |

约束与边界：

- 进程插件**不能**注册能力实现对象（`provide` 不在 `HostCall` 白名单里）；`contributes.capabilities` 只做声明。
- 管道走 RPC 往返；Hub 的 Inbound/Outbound 预算默认 50ms，进程往返超时按 `pass` 放行（这是预算设计的一部分，不是故障）。
- 插件进程崩溃 / 退出 → 状态 `Failed`，事件订阅、管道、能力全部撤销。
- SDK：`ServerExPlugin/_sdk/server-plugin.mjs` 的 `definePlugin({ activate, deactivate })`，`host` 是 RPC 代理（`host.on` / `host.onPipeline` 在本地登记，转发由内核按清单执行）。
- 示例：`examples/ServerExPlugin/PingPong/`；复制到 `ServerExPlugin/PingPong/` 后重启 Hub，执行 `trust PingPong` 启用。

---

## 18. 2026-12-16 评审修复记录

| 评审问题 | 修复 |
|---|---|
| 异步事件订阅者 reject → unhandledRejection 崩进程 | `event-bus.js`：`flushNow` 检查 handler 返回值 Promise，`ret.then(undefined, onError)`；kernel `#reportPluginError` 写日志 + `pluginError` 事件 + 发布 `PluginError` |
| 超时/失败后迟到 `provide`/`on`/`onPipeline` 留下副作用 | kernel 给每个 `host` 绑定 generation 守卫；`provide/on/off/onPipeline/send/store.*/config.*` 检查 generation + 状态（`CONTEXT_STALE`） |
| 生命周期并发重入 | `#withLock(entry, fn)` 串行队列；`activate`/`deactivate` 走锁 |
| 依赖级联缺失 / stopAll 非拓扑逆序 | `deactivate` 先 `#cascadeDeactivate` 停用依赖者（含传递）；`#topoOrder()` 拓扑排序，`stopAll` 逆序 |
| 管道/事件共享引用被绕过校验 | pipeline 每个插件拿到 `structuredClone` 的独立副本，仅显式 `replace` 生效；event-bus publish + 每订阅者克隆；Hub 发布用 `#projectMessage` 白名单投影；Outbound replace 增加类型/长度校验 |
| `ServerStopping` 永远收不到 | `main()` shutdown 顺序改为：publish `ServerStopping` → 等 setImmediate 派发 → `kernel.stopAll()` |
| 进程宿主边界：stdout 无上限 / env+cwd 继承 | `process-host.js`：`MAX_LINE_BYTES = 1 MiB` 超限终止；`cwd = 插件目录`；env 白名单 + `TYCHAT_PLUGIN_ID`/`TYCHAT_PLUGIN_DIR`；`hello` 必须返回匹配 `apiVersion` 否则失败；进程插件不注册 capabilities |
| files 首次启用无指引 | README 增「服务端插件首次启用」：`trust FileTransferServerTool` 后重启（旧名 files 已改）；`main()` 启动输出会列出未信任插件与提示 |
| 文档与实现漂移 | 文档 §4/§6/§11/§12 更新（删除不存在的 `host-api.js`，未实现 HostApi 标 🧭 规划，入口扩展名修正） |
| 信任只哈希清单文本 | 指纹改为目录内容：清单 + 全部非 `.` 开头文件（相对路径 + 内容） |
| 事件队列静默丢 / PluginError 未发布 | 队列满记 warn（首次及每 100 次）；`PluginError` 事件由 `#reportPluginError` 发布；process 崩溃也上报 |
| 能力冲突无规则 / 进程外能力占 providers | `registry.provide` 冲突抛错（后来者激活失败）；进程插件不 register capabilities |
| 配置/信任写入非原子 | `renameSync` 原子替换（`.tmp` 临时文件） |
| 重复 activate 重复执行模块顶层副作用 | 模块缓存在 `entry.module`（同一扫描周期内复用），停用不再清空 |
| 运行时 `scan()` 会停掉全部插件 | `scan()` 有活跃插件时拒绝，需 `stopAll()` 或 `scan({ force: true })` |

**后续已实现（2026-12-20）**：越权审计落盘/轮转 + `audit` 命令（`kernel/audit-log.js`，默认单文件 1 MiB、保留 `.1`/`.2` 两个历史文件 + 200 条内存环）；进程外资源配额（`runtime.limits`：内存轮询/输出总量/最长存活 → 超限终止 + 熔断）。**仍缺**：CPU 时间硬配额、原生 Job Object/进程数上限（纯 Node 无原生绑定；内存轮询是主进程软限额、macOS 跳过）。

## 定时任务 host.schedule（P2 §4.3）

- 进程内插件与进程外 SDK 使用同一签名：`const id = host.schedule(name, handler, intervalMs, { once?, payload?, id? })`；
  `host.unschedule(id)` 取消。到点调用 `handler(payload, { id, name, count })`（进程内直接回调；进程外向插件发 `ScheduleTick` 请求，5 s 超时）。
- 约束：`name` 为 1–64 个 `[A-Za-z0-9._-]`；`intervalMs` 为 1000..86400000 的整数；每插件最多 32 个任务；同 id 覆盖旧任务；
  `once: true` 触发一次后自动移除。插件停用、激活失败或进程退出后内核清理全部任务（`#scheduleClear`），tick 时插件非 Active 也会自清理。
- 走 `HostCall` 线名白名单：`Schedule` / `Unschedule`（`PROCESS_HOST_METHODS`）；无需新权限（已信任插件模型，与 HostConfigGet/Set 一致）。
- 测试：`hub/test/kernel-host-api.test.js`（进程内定时触发/停用清理/参数校验/上限）；进程外 SDK 的同样调用需在可 spawn 的真实进程环境验证。

## 进程外插件资源配额（P2 §4.4）

- 服务端清单 `runtime.limits`（全部可选，缺省见下）：
  - `memoryMb`（默认 1024，0 = 不检查）：每 `memoryPollMs`（默认 2000，>=200）轮询一次主进程内存——
    Windows 用 `tasklist /FI "PID eq <pid>" /FO CSV /NH`（Working Set），Linux 读 `/proc/<pid>/status` 的 VmRSS；macOS 暂不支持（跳过）；
  - `maxOutputBytes`（默认 32 MiB）：stdout+stderr 累计输出字节上限；
  - `maxLifetimeMs`（默认 0 = 不限，>=1000）：进程最长存活时间；
  - `maxTrips`（默认 3，1..100）与 `tripWindowMs`（默认 5 分钟，>=1000）：熔断窗口。
- 任一超限（`ProcessHost.#trip`）：终止进程树（Windows `taskkill /PID <pid> /T /F`；其它 SIGKILL）→ 以 `limitTripped: true`
  通知内核 → 内核在窗口内累计 `entry.limitTrips`；达到 `maxTrips` 后 `circuitBroken = true`：
  之后 `kernel.activate(id)` 直接返回 false（state=Failed，error 写明「熔断：…」），直到 `kernel.resetCircuit(id)`；
  `kernel.isCircuitBroken(id)` 可查询。
- 清单校验：`runtime.limits` 必须是对象；数值字段必须是范围内的整数（越界 → 该插件清单无效）。
- **局限**：没有 CPU 时间硬配额，也没有真正的 OS Job Object——`hub` 零 npm 依赖、纯 Node 无原生绑定；
  内存监控是软限额（轮询间隔、只看主进程、不含子进程树累计）；进程树终止在 Windows 依赖 `taskkill`。
- 测试：`hub/test/limits.test.js`（内存输出解析、limits 默认/覆盖/非法校验；真进程超限→熔断→resetCircuit 的用例在不能 spawn 的环境自动跳过）。

## 只读消息卡片（P2 §4.1 最小版）

- 服务端插件：`host.send(channelId, text, { card: { title, body, fields: [{ label, value }] } })`（进程外 SDK 同签名；
  核心把 `opts.card` 经 `HostCall Send` 第三参透传）；`hub.systemMessage(channel, text, card)` 把它放进消息 `body.card`。
- `host.sendTo` / `host.broadcast` 的 `env.body.card` 原样保留（`normalizeOutboundEnvelope` 不裁剪 body）。
- 无按钮/表单/交互（等 v2 契约窗口）；字段上限与截断规则见 `protocol/docs/plugin-api.md §5`。
- 测试：`hub/test/kernel-host-api.test.js`（`host.send` 第三参 card 落库、`store.getMessage` 回带 `body.card`）。

## 消息渲染装饰 decor（P2 §4.2）

- `host.send(channelId, text, card, decor)`：第四参 `decor`（`{ badges?, fold?, linkPreview? }`，见 `protocol/docs/plugin-api.md §5`）写进消息 `body.decor`；
  服务端 SDK：`host.send(channelId, text, { card, decor })`（经 `HostCall Send` 透传第三/四参）。
- `sendTo`/`broadcast` 的 `env.body.decor` 原样保留；`store` 无需新列。
- 客户端渲染为只读文本：角标进消息元信息，`fold`/`linkPreview` 作为正文末尾的文本块（`▸ 标题` / `[链接] 标题`），不做自动抓取（由插件提供文字）。
- 测试：`hub/test/kernel-host-api.test.js`（host.send 第四参 decor 落库/回带）。

## 交互式卡片（P2 §4.1 补）

- `host.send(channelId, text, card, decor)`：若 `card` 是对象且没有 `plugin` 字段，内核自动补成发送方插件 id（`{...card, plugin: id}`），
  这样客户端点了卡片按钮/表单后知道把 `HostCardAction` 发给谁；`sendTo`/`broadcast` 的 `env.body.card.plugin` 由插件自己填写。
- 卡片 `actions`（≤6）/`form`（≤8 字段）的声明与交互约定见 `protocol/docs/plugin-api.md §5`；`HostCardAction` 请求的 `values` 来自表单字段（按 name）。
- 插件处理器逻辑：收到 `HostCardAction` 后可返回 `{text}`（客户端当普通消息发送）或 `{handled:true}`，也可用 `host.send` 发新消息呈现结果。
- 测试：`hub/test/kernel-host-api.test.js`（`host.send` 第三参 card 后 `body.card.plugin === 'cardsend'`）。

## 客户端插件发出的卡片（2026-12-21 补）

- `hub` 的 `chat.send` 文本消息保留可选 `body.card`（对象且 ≤16 KiB；非对象/超限回 `BAD_FRAME`/`PAYLOAD_TOO_LARGE`；Inbound 管道 `replace` 只改文本、保留 card）；
  `card.plugin` 真实性由客户端内核保证（`ChatSendAsUser` 强制填发送插件 id），Hub 原样落库/转发。
- `host.sendTo` / `host.broadcast`：`env.body.card` 没有 `plugin` 时内核自动补发送方插件 id（与 `host.send` 一致）；已填则保留。
- 测试：`hub/test/hub.test.js`（chat.send 带 card 落库/跨端回显、非法 card 被拒）；`hub/test/kernel-host-api.test.js`（sendTo/broadcast 自动补 plugin、已填不覆盖）。
