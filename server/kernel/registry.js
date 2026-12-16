/**
 * 能力注册表（XPR-Server S4）。
 *
 * 插件在清单 `contributes.capabilities` 里声明自己提供的能力（如 file.transfer、
 * transport.websocket）。激活时登记、停用时撤销；插件只能查询当前有哪些能力，
 * 内核不做业务判断。
 */

export class CapabilityRegistry {
  /** @type {Map<string, Set<string>>} capability → pluginIds */
  #map = new Map();
  /** @type {Map<string, Map<string, any>>} capability → (pluginId → 实现对象) */
  #impls = new Map();

  /**
   * @param {string} pluginId
   * @param {string[]} capabilities
   */
  register(pluginId, capabilities = []) {
    for (const cap of capabilities) {
      if (typeof cap !== 'string' || cap.length === 0) continue;
      if (!this.#map.has(cap)) this.#map.set(cap, new Set());
      this.#map.get(cap).add(pluginId);
    }
  }

  /**
   * 登记某插件对某能力的实现对象（host.provide 内部调用）。
   * @param {string} name
   * @param {string} pluginId
   * @param {any} impl
   */
  provide(name, pluginId, impl) {
    if (typeof name !== 'string' || name.length === 0) return;
    // 冲突规则：一个能力在任一时刻只能有一个提供者；
    // 后来者直接失败（不静默覆盖、也不靠"最先 provide"碰运气）
    const existing = this.#impls.get(name);
    if (existing) {
      for (const other of existing.keys()) {
        if (other !== pluginId) {
          throw new Error(`能力 ${name} 已被插件 ${other} 提供（冲突）`);
        }
      }
    }
    if (!this.#map.has(name)) this.#map.set(name, new Set());
    this.#map.get(name).add(pluginId);
    if (!existing) this.#impls.set(name, new Map());
    this.#impls.get(name).set(pluginId, impl);
  }

  /** 取某能力的第一个实现对象；没有返回 null */
  get(name) {
    const map = this.#impls.get(name);
    if (!map) return null;
    const first = map.values().next();
    return first.done ? null : first.value;
  }

  /** 某能力的全部实现 [{pluginId, impl}] */
  implementations(name) {
    const map = this.#impls.get(name);
    if (!map) return [];
    return [...map.entries()].map(([pluginId, impl]) => ({ pluginId, impl }));
  }

  /** 插件停用/卸载时撤销它的全部能力 */
  unregisterPlugin(pluginId) {
    for (const [cap, set] of this.#map) {
      set.delete(pluginId);
      if (set.size === 0) this.#map.delete(cap);
    }
    for (const [cap, map] of this.#impls) {
      map.delete(pluginId);
      if (map.size === 0) this.#impls.delete(cap);
    }
  }

  has(name) {
    return this.#map.has(name);
  }

  /** @returns {string[]} 提供该能力的插件 id */
  providers(name) {
    return [...(this.#map.get(name) ?? [])];
  }

  /** @returns {{name:string, providers:string[]}[]} */
  list() {
    return [...this.#map.entries()]
      .map(([name, set]) => ({ name, providers: [...set] }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** @returns {string[]} */
  names() {
    return [...this.#map.keys()].sort();
  }
}
