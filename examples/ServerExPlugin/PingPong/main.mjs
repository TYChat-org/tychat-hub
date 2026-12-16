/**
 * 进程外 PingPong 示例插件。
 *
 * 部署方式：把本目录整体复制到 Hub 安装目录下的 ServerExPlugin/PingPong/，
 * 然后重启 Hub，在控制台执行 `trust PingPong` 允许它加载。
 * 相对 SDK 路径 '../_sdk/server-plugin.mjs' 依赖这个位置关系。
 *
 * 行为：有人发 !ping 时，以系统身份往同一频道回一条 pong。
 */

import { definePlugin } from '../_sdk/server-plugin.mjs';

definePlugin({
  async activate(host) {
    host.on('ChatMessageStored', (msg) => {
      if (msg?.body?.kind === 'text' && msg.body.text === '!ping') {
        host.send(msg.to, 'pong').catch((err) => {
          host.log.warn(`发送 pong 失败：${err?.message ?? err}`);
        });
      }
    });
    host.log.info('PingPong 已就绪');
  },
});
