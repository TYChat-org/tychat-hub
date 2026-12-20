/**
 * 服务端管理命令（控制台）。
 *
 * 只在交互式控制台里接管 stdin；被管道/重定向时不注册，
 * 不影响自动化脚本和 CI。
 *
 * 用法：在 TYChat-backend 拉起服务端后，直接在同一个控制台窗口敲命令。
 */

import readline from 'node:readline';

import { DEFAULT_CHANNEL } from './store.js';

const COMMAND_DOCS = [
  {
    group: '信息',
    name: 'help',
    aliases: ['?', 'h'],
    usage: '[命令]',
    summary: '显示本帮助；help <命令> 查看单条命令的详细说明',
    example: 'help ban',
  },
  {
    group: '信息',
    name: 'status',
    aliases: ['st'],
    usage: '',
    summary: '运行状态：在线人数、运行时长、端口、邀请码、数据库',
  },
  {
    group: '信息',
    name: 'online',
    aliases: ['users'],
    usage: '',
    summary: '列出在线用户（名字、ID、所在频道）',
  },
  {
    group: '信息',
    name: 'channels',
    aliases: [],
    usage: '',
    summary: '列出频道、成员数与最新消息序号',
  },
  {
    group: '信息',
    name: 'stats',
    aliases: [],
    usage: '',
    summary: '运行统计：消息总数、用户数、频道数、连接数、运行时长',
  },
  {
    group: '信息',
    name: 'audit',
    aliases: [],
    usage: '[条数]',
    summary: '插件越权审计：最近 N 条（默认 20；有 dataDir 时读落盘 audit/audit.jsonl，含轮转历史）',
    example: 'audit 50',
  },
  {
    group: '用户与邀请',
    name: 'invite',
    aliases: [],
    usage: '[new]',
    summary: '显示当前邀请码；invite new 重新生成（只影响新连接）',
    example: 'invite new',
  },
  {
    group: '用户与邀请',
    name: 'kick',
    aliases: [],
    usage: '<名字|ID>',
    summary: '断开某个在线用户（支持前缀匹配）',
    example: 'kick 张三',
  },
  {
    group: '用户与邀请',
    name: 'ban',
    aliases: [],
    usage: '<IP|名字>',
    summary: '封禁：踢下线并拒绝该 IP 再次连接',
    example: 'ban 192.168.1.20',
  },
  {
    group: '用户与邀请',
    name: 'unban',
    aliases: [],
    usage: '<IP|名字>',
    summary: '解除封禁',
  },
  {
    group: '用户与邀请',
    name: 'bans',
    aliases: ['banlist'],
    usage: '',
    summary: '列出已封禁的 IP',
  },
  {
    group: '消息',
    name: 'msg',
    aliases: [],
    usage: '[#频道] <文本>',
    summary: '以系统身份发消息；省略频道发到 #general',
    example: 'msg #general 服务器将在 10 分钟后维护',
  },
  {
    group: '插件',
    name: 'plugins',
    aliases: ['plugin'],
    usage: '',
    summary: '列出插件及其状态、信任状态',
  },
  {
    group: '插件',
    name: 'trust',
    aliases: [],
    usage: '<插件id>',
    summary: '确认信任某插件的当前清单（重启后生效）',
  },
  {
    group: '插件',
    name: 'untrust',
    aliases: [],
    usage: '<插件id>',
    summary: '撤销对某插件的信任',
  },
  {
    group: '其他',
    name: 'stop',
    aliases: ['quit', 'exit'],
    usage: '',
    summary: '优雅停止服务端（也可以直接按 Ctrl+C）',
  },
];

const GROUP_ORDER = ['信息', '用户与邀请', '消息', '插件', '其他'];

function formatCommandNames(doc) {
  return [doc.name, ...(doc.aliases || [])].join(' / ');
}

function buildHelp() {
  const lines = ['服务端管理命令（不区分大小写；名字 / 别名）', ''];
  for (const group of GROUP_ORDER) {
    const docs = COMMAND_DOCS.filter((d) => d.group === group);
    if (docs.length === 0) continue;
    lines.push(`【${group}】`);
    for (const doc of docs) {
      const usage = doc.usage ? ` ${doc.usage}` : '';
      lines.push(`  ${formatCommandNames(doc)}${usage}  —  ${doc.summary}`);
    }
    lines.push('');
  }
  lines.push('提示：help <命令> 查看单条命令详情（例：help ban）；Ctrl+C 也可以停止服务端。');
  return lines.join('\n');
}

function findCommandDoc(name) {
  const key = name.toLowerCase();
  return COMMAND_DOCS.find((d) => d.name === key || (d.aliases || []).includes(key)) || null;
}

function buildCommandHelp(name) {
  const doc = findCommandDoc(name);
  if (!doc) return `没有这个命令：${name}。输入 help 查看可用命令。`;
  const usage = `${doc.name}${doc.usage ? ' ' + doc.usage : ''}`;
  const lines = [
    `${usage}  —  ${doc.summary}`,
    `  别名 : ${doc.aliases && doc.aliases.length ? doc.aliases.join(', ') : '无'}`,
    `  用法 : ${usage}`,
  ];
  if (doc.example) lines.push(`  示例 : ${doc.example}`);
  return lines.join('\n');
}

const HELP = buildHelp();

/** 毫秒 → “1 小时 23 分” */
function formatUptime(ms) {
  if (!ms || ms < 0) return '刚刚启动';
  const totalMin = Math.floor(ms / 60000);
  const d = Math.floor(totalMin / (60 * 24));
  const h = Math.floor((totalMin % (60 * 24)) / 60);
  const m = totalMin % 60;

  const parts = [];
  if (d > 0) parts.push(`${d} 天`);
  if (h > 0) parts.push(`${h} 小时`);
  if (m > 0 || parts.length === 0) parts.push(`${m} 分`);
  return parts.join(' ');
}

/**
 * 执行一条命令。
 * @returns {string} 要打印的文本（空字符串表示什么都不输出）
 */
export function runAdminCommand(hub, line, { onStop, kernel = null } = {}) {
  const raw = String(line ?? '').trim();
  if (!raw) return '';

  const space = raw.search(/\s/);
  const cmd = (space < 0 ? raw : raw.slice(0, space)).toLowerCase();
  const rest = space < 0 ? '' : raw.slice(space + 1).trim();

  switch (cmd) {
    case 'help':
    case '?':
    case 'h':
      return rest ? buildCommandHelp(rest.split(/\s+/)[0]) : HELP;

    case 'status':
    case 'st': {
      const s = hub.stats();
      return [
        `服务端    : ${s.serverName} (${s.serverId})`,
        `监听      : ${s.port}${s.filePort ? `（文件 ${s.filePort}）` : ''}`,
        `运行时长  : ${formatUptime(s.uptimeMs)}`,
        `在线      : ${s.online} 人 / ${s.clients} 个连接`,
        `邀请码    : ${s.invite}`,
        `数据库    : ${s.db}`,
      ].join('\n');
    }

    case 'online':
    case 'users': {
      const list = hub.onlineUsers();
      if (list.length === 0) return '当前没有在线用户。';

      const lines = [`在线用户（${list.length}）：`];
      for (const u of list) {
        const chans = u.channels.length > 0 ? u.channels.join(', ') : '（无频道）';
        lines.push(`  ● ${u.name}  ${u.id}  ${chans}`);
      }
      return lines.join('\n');
    }

    case 'channels': {
      const chans = hub.stats().channels;
      if (chans === 0) return '没有频道。';

      const list = hub.listChannelSummary();
      const lines = [`频道（${list.length}）：`];
      for (const c of list) {
        const last = c.lastSeq > 0 ? `最新 #${c.lastSeq}` : '暂无消息';
        lines.push(`  ${c.id.padEnd(16)} 成员 ${String(c.members).padEnd(3)} ${last}`);
      }
      return lines.join('\n');
    }

    case 'invite': {
      if (!rest) return `当前邀请码：${hub.invite}`;
      if (rest.toLowerCase() === 'new') {
        const code = hub.generateInvite();
        return `邀请码已更新：${code}（已登录的同事不受影响，新连接需要新码）`;
      }
      if (rest.toLowerCase() === 'set') {
        return '用法：invite new（随机生成）；如需指定固定码，请改 settings/hub.config 后重启。';
      }
      return `未知参数：${rest}。用法：invite（显示当前邀请码） / invite new（重新生成）`;
    }

    case 'kick': {
      if (!rest) return '用法：kick <名字或用户ID>';
      const kicked = hub.kick(rest);
      if (kicked.length === 0) return `没有找到在线用户：${rest}`;
      return `已断开：${kicked.join('、')}`;
    }

    case 'ban': {
      if (!rest) return '用法：ban <IP 或用户名>';
      const r = hub.ban(rest);
      if (!r) return `没有找到：${rest}（既不是在线用户，也不像 IP）`;

      const kicked = r.kicked.length > 0 ? `，已断开 ${r.kicked.join('、')}` : '';
      const by = r.byName ? `（标识：${rest}）` : '';
      return `已封禁 ${r.ip}${by}${kicked}。对方下次连接会被直接拒绝。`;
    }

    case 'unban': {
      if (!rest) return '用法：unban <IP 或用户名>';
      const r = hub.unban(rest);
      if (!r) return `没有找到与「${rest}」对应的 IP`;
      return r.removed
        ? `已解封 ${r.ip}`
        : `${r.ip} 本来就不在封禁列表里`;
    }

    case 'bans':
    case 'banlist': {
      const list = hub.listBans();
      if (list.length === 0) return '当前没有封禁记录。';

      const lines = [`已封禁的 IP（${list.length}）：`];
      for (const b of list) {
        lines.push(`  ${b.ip.padEnd(18)} ${b.name || '（未识别用户）'}`);
      }
      return lines.join('\n');
    }

    case 'msg': {
      if (!rest) return '用法：msg <频道> <文本>，例如：msg #general 服务器将在 10 分钟后维护';

      const m = rest.match(/^(#[^\s]+)\s+([\s\S]+)$/);
      const channel = m ? m[1] : DEFAULT_CHANNEL;
      const text = m ? m[2] : rest;

      if (!text.trim()) return '消息内容不能为空。';

      const sent = hub.systemMessage(channel, text);
      if (!sent) return `频道不存在：${channel}`;
      return `已发送到 ${channel}（#${sent.seq}）：${text}`;
    }

    case 'stats': {
      const s = hub.stats();
      return [
        '运行统计：',
        `  消息总数 : ${s.maxSeq}`,
        `  用户总数 : ${s.users}`,
        `  频道总数 : ${s.channels}`,
        `  当前连接 : ${s.clients}（在线 ${s.online}）`,
        `  运行时长 : ${formatUptime(s.uptimeMs)}`,
      ].join('\n');
    }

    case 'audit': {
      if (!kernel) return '插件内核未接入。';
      const n = Number.parseInt(rest, 10);
      const limit = Number.isFinite(n) && n > 0 ? Math.min(n, 200) : 20;
      const list = typeof kernel.auditQuery === 'function'
        ? kernel.auditQuery({ limit })
        : kernel.auditLog().slice(-limit);
      if (list.length === 0) return '没有审计记录。';
      const persisted = kernel.auditPersisted === true;
      const rows = list.map((r) => `  ${new Date(r.ts).toLocaleString()}  ${r.pluginId}  ${r.action}  需要 ${r.permission}`);
      return [
        `审计记录（最近 ${list.length} 条，${persisted ? '落盘 audit/audit.jsonl + 内存环' : '仅内存环（未接入 dataDir）'}）：`,
        ...rows,
      ].join('\n');
    }

    case 'plugins':
    case 'plugin': {
      if (!kernel) return '插件内核未接入。';
      const list = kernel.plugins;
      if (list.length === 0) return '没有已发现的插件（ServerExPlugin 为空）。';
      const rows = list.map((p) => {
        const ti = kernel.trustInfo(p.manifest.id);
        const trust = ti?.trusted
          ? '已信任'
          : (ti?.changed ? '待重新确认' : '未信任');
        return `  ${p.manifest.id}  v${p.manifest.version}  ${p.state}  [${trust}]${p.error ? '  ' + p.error : ''}`;
      });
      return ['插件：', ...rows].join('\n');
    }

    case 'trust': {
      if (!kernel) return '插件内核未接入。';
      if (!rest) return '用法：trust <插件id>';
      if (!kernel.has(rest)) return `找不到插件：${rest}`;
      const ti = kernel.trustInfo(rest);
      kernel.trust(rest);
      return `已信任 ${rest}（清单 ${ti?.currentHash?.slice(0, 12) ?? '?'}）。重启服务端后生效。`;
    }

    case 'untrust': {
      if (!kernel) return '插件内核未接入。';
      if (!rest) return '用法：untrust <插件id>';
      if (!kernel.has(rest)) return `找不到插件：${rest}`;
      kernel.revokeTrust(rest);
      return `已撤销对 ${rest} 的信任。`;
    }

    case 'stop':
    case 'quit':
    case 'exit':
      if (onStop) {
        onStop();
        return '正在停止服务端…';
      }
      return '当前环境不支持通过命令停止，请按 Ctrl+C。';

    default:
      return `未知命令：${cmd}。输入 help 查看可用命令，help <命令> 查看详情。`;
  }
}

/**
 * 接管控制台输入。
 *
 * @param {import('./hub.js').Hub} hub
 * @param {{onStop?: Function, log?: Console}} [opts]
 * @returns {import('node:readline').Interface|null}
 */
export function startAdminConsole(hub, { onStop, log = console, force = false, kernel = null } = {}) {
  // 非交互（管道/重定向）时不接管，避免和自动化脚本抢 stdin；
  // 自动化测试可用 TYCHAT_CONSOLE=1 强制启用。
  const interactive = process.stdin.isTTY || force || process.env.TYCHAT_CONSOLE === '1';
  if (!interactive) return null;

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });

  rl.setPrompt('tychat> ');
  rl.prompt();

  rl.on('line', (line) => {
    let out = '';
    try {
      out = runAdminCommand(hub, line, { onStop, kernel });
    } catch (err) {
      out = `命令执行失败：${err.message}`;
    }
    if (out) process.stdout.write(`${out}\n`);
    rl.prompt();
  });

  rl.on('close', () => {
    process.stdout.write('\n');
  });

  rl.on('SIGINT', () => {
    process.stdout.write('\n');
    if (onStop) onStop();
  });

  log.info('[hub] 管理命令已启用：输入 help 查看命令列表，help <命令> 看详情');
  return rl;
}
