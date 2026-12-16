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

  /** 插件停用/卸载时撤销它的全部能力 */
  unregisterPlugin(pluginId) {
    for (const [cap, set] of this.#map) {
      set.delete(pluginId);
      if (set.size === 0) this.#map.delete(cap);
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
