/**
 * UDP 广播发现（服务端侧应答 + 客户端侧探测）。
 *
 * 协议（shared/protocol.md 第 5 节）：
 *   客户端 → 广播 : TYCHAT1|DISCOVER
 *   Hub    → 单播 : TYCHAT1|ADVERTISE|{"port":8418,"name":"…","users":12,"proto":1}
 *
 * 为什么不用 mDNS：
 *   Windows 的组播在部分企业网络被禁，而定向广播几乎总能通；
 *   而且文本协议便于用 netcat 手工排错。mDNS 留到 V2。
 */

import dgram from 'node:dgram';
import os from 'node:os';

import { DISCOVERY_PORT, DISCOVERY_WAIT_MS, PROTOCOL_VERSION } from './constants.js';

export const DISCOVERY_PREFIX = 'TYCHAT1';
export const DISCOVER_PACKET = 'TYCHAT1|DISCOVER';

/**
 * 虚拟/隧道网卡关键字。
 * 这些接口上的广播只会打到宿主机自己，白等 1.5 秒，必须排除。
 */
const VIRTUAL_IFACE_PATTERNS = [
  /vEthernet/i, // Hyper-V / WSL2
  /VMware/i,
  /VirtualBox/i,
  /Hyper-V/i,
  /WSL/i,
  /TAP-?/i,
  /Tap-Windows/i,
  /Tailscale/i,
  /ZeroTier/i,
  /Steam/i, // Steam++ 的 TUN
  /Docker/i,
  /Npcap/i,
  /Radmin/i,
  /OpenVPN/i,
  /WireGuard/i,
  /Loopback/i,
];

/**
 * 挑出适合发送广播的物理网卡 IPv4 地址。
 * @returns {{name:string,address:string,netmask:string,broadcast:string}[]}
 */
export function pickLanInterfaces() {
  /** @type {{name:string,address:string,netmask:string,broadcast:string}[]} */
  const out = [];

  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (VIRTUAL_IFACE_PATTERNS.some((re) => re.test(name))) continue;

    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      out.push({
        name,
        address: a.address,
        netmask: a.netmask,
        broadcast: broadcastOf(a.address, a.netmask),
      });
    }
  }

  return out;
}

/** 由 IP 与掩码算出定向广播地址 */
export function broadcastOf(address, netmask) {
  const ip = ipToInt(address);
  const mask = ipToInt(netmask);
  if (ip === null || mask === null) return '255.255.255.255';
  return intToIp(((ip & mask) | (~mask >>> 0)) >>> 0);
}

function ipToInt(ip) {
  const parts = String(ip).split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function intToIp(n) {
  return [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff].join('.');
}

/**
 * 解析一条发现报文。
 * @param {string} text
 * @returns {{kind:'DISCOVER'} | {kind:'ADVERTISE', info:object} | null}
 */
export function parsePacket(text) {
  const trimmed = String(text).trim();
  if (!trimmed.startsWith(`${DISCOVERY_PREFIX}|`)) return null;

  const parts = trimmed.split('|');
  if (parts.length < 2) return null;

  if (parts[1] === 'DISCOVER') return { kind: 'DISCOVER' };

  if (parts[1] === 'ADVERTISE') {
    if (parts.length < 3) return null;
    try {
      const info = JSON.parse(parts.slice(2).join('|'));
      if (info === null || typeof info !== 'object' || Array.isArray(info)) return null;
      return { kind: 'ADVERTISE', info };
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Hub 侧的发现应答器。
 */
export class Discovery {
  #port;
  #socket = null;
  #getInfo;
  #log;
  #actualPort = 0;
  #answered = 0;

  /**
   * @param {object} opts
   * @param {number} [opts.port] 默认 47811；传 0 可让系统分配（测试用）
   * @param {() => object} opts.getInfo 返回当前 Hub 信息
   * @param {{info:Function,warn:Function,error:Function}} [opts.logger]
   */
  constructor({ port = DISCOVERY_PORT, getInfo, logger = console } = {}) {
    if (typeof getInfo !== 'function') throw new Error('Discovery 需要 getInfo 回调');
    this.#port = port;
    this.#getInfo = getInfo;
    this.#log = logger;
  }

  get port() {
    return this.#actualPort;
  }

  get answeredCount() {
    return this.#answered;
  }

  /** @returns {Promise<number>} 实际端口 */
  async start() {
    if (this.#socket) throw new Error('Discovery 已经启动');

    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.#socket = sock;

    sock.on('message', (msg, rinfo) => this.#onMessage(msg, rinfo));
    sock.on('error', (err) => this.#log.error(`[discovery] ${err.message}`));

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        sock.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        sock.off('error', onError);
        resolve();
      };
      sock.once('error', onError);
      sock.once('listening', onListening);
      sock.bind(this.#port, '0.0.0.0');
    });

    sock.setBroadcast(true);
    this.#actualPort = sock.address().port;
    this.#log.info(`[discovery] UDP ${this.#actualPort} 就绪`);
    return this.#actualPort;
  }

  async stop() {
    if (!this.#socket) return;
    const sock = this.#socket;
    this.#socket = null;
    await new Promise((resolve) => {
      try {
        sock.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  #onMessage(msg, rinfo) {
    const parsed = parsePacket(msg.toString('utf8'));
    if (!parsed || parsed.kind !== 'DISCOVER') return;

    let info;
    try {
      info = this.#getInfo();
    } catch (err) {
      this.#log.error(`[discovery] getInfo 失败: ${err.message}`);
      return;
    }

    const payload = `${DISCOVERY_PREFIX}|ADVERTISE|${JSON.stringify({
      // id 让客户端在收到多份应答（全局广播 + 各网卡定向广播都会打到同一个 Hub）时去重
      id: info.id ?? '',
      port: info.port,
      name: info.name ?? 'TYChat Hub',
      ver: info.ver ?? '0.1.0',
      users: info.users ?? 0,
      proto: info.proto ?? PROTOCOL_VERSION,
    })}`;

    this.#socket?.send(payload, rinfo.port, rinfo.address, (err) => {
      if (err) {
        this.#log.warn(`[discovery] 应答失败 ${rinfo.address}:${rinfo.port} ${err.message}`);
        return;
      }
      this.#answered++;
    });
  }
}

/**
 * 客户端侧：广播 DISCOVER 并收集应答。
 *
 * @param {object} [opts]
 * @param {number} [opts.port]
 * @param {number} [opts.timeoutMs]
 * @param {string[]} [opts.extraTargets] 额外单播目标（测试用 127.0.0.1）
 * @returns {Promise<{address:string,port:number,name:string,users:number,ver:string,proto:number}[]>}
 */
export function discoverHubs({
  port = DISCOVERY_PORT,
  timeoutMs = DISCOVERY_WAIT_MS,
  extraTargets = ['127.0.0.1'],
} = {}) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    /** @type {Map<string, object>} 按 address:port 去重 */
    const found = new Map();
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.close();
      } catch {
        /* ignore */
      }
      resolve([...found.values()]);
    };

    const timer = setTimeout(finish, timeoutMs);

    sock.on('error', () => finish());

    sock.on('message', (msg, rinfo) => {
      const parsed = parsePacket(msg.toString('utf8'));
      if (!parsed || parsed.kind !== 'ADVERTISE') return;
      const info = parsed.info;
      // 同一个 Hub 可能从多个网卡各回一份，按 id 去重；没有 id 时按 port+name 去重
      const key = (typeof info.id === 'string' && info.id)
        ? `id:${info.id}`
        : `${info.port}:${info.name ?? ''}`;
      if (!found.has(key)) {
        found.set(key, {
          id: String(info.id ?? ''),
          address: rinfo.address,
          port: Number(info.port) || 0,
          name: String(info.name ?? ''),
          users: Number(info.users) || 0,
          ver: String(info.ver ?? ''),
          proto: Number(info.proto) || 0,
        });
      }
    });

    sock.bind(() => {
      sock.setBroadcast(true);

      const packet = Buffer.from(DISCOVER_PACKET, 'utf8');
      const targets = new Set(['255.255.255.255', ...extraTargets]);
      for (const iface of pickLanInterfaces()) targets.add(iface.broadcast);

      for (const target of targets) {
        sock.send(packet, port, target, () => {
          /* 单个目标失败不影响其它 */
        });
      }
    });
  });
}
