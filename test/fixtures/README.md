# 服务端测试夹具

`PingPong/` 是 `examples/ServerExPlugin/PingPong/` 的测试用副本，供 `kernel-process.test.js`
的「SDK + 示例插件」用例在拆仓后仍能自包含运行（Hub 仓自带 `ServerExPlugin/_sdk`，测试夹具放本目录，
不再依赖 `examples/` 目录）。

同步规则：拆仓前必须与正式文件逐字节一致，由 `node scripts/check-fixtures.mjs` 校验；
拆仓后源文件不在本仓时该比对自动跳过。
