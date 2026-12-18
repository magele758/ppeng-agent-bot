# 共享测试支撑

公开入口只有 `scripts/test/support/index.mjs`。测试代码从这里引用，不要另写一套 `createServer` + `listen(0, '127.0.0.1')` 或裸 `mkdtempSync(tmpdir())`。

> 改 `support/` 公开导出须同步更新本 README。

当前公开导出：

- `createTempDir`
- `startLoopbackServer`
- `waitUntil`

## createTempDir

重导出自 `scripts/test/helpers/create-temp-dir.mjs`。签名：

`createTempDir(t, prefix?)`

- `t`：`node:test` 的测试上下文，必须带 `t.after`。没有 `t.after` 时抛出 `TypeError`，不会创建目录。
- `prefix`：可选。默认 `ppeng-test-`。不以 `-` 结尾时会自动补上。
- 返回：已创建的临时目录绝对路径。

回收：调用时登记目录。它会包住同一上下文上之后的 `t.after`，让这些钩子先按登记顺序跑完，再删除目录。进程退出时仍会再扫一遍还没删掉的目录。

## startLoopbackServer

签名：

`startLoopbackServer(t, handler, opts?)`

- `t`：必须带 `t.after`。没有则抛出 `TypeError`，不会监听。
- `handler(req, res)`：HTTP 请求处理函数，可以是同步或返回 Promise。同步抛出的断言错误会继续抛出，让用例失败；其它错误结束为 HTTP 500，避免单个处理函数把端口泄漏掉。异步断言失败会在下一轮事件循环抛出。
- `opts.host`：可选，默认 `127.0.0.1`。
- `opts.signal`：可选 `AbortSignal`。调用前已经取消则抛出 `AbortError` 且不监听。监听过程中或监听成功后取消，会关闭服务器并释放端口；监听过程中取消还会让返回的 Promise 拒绝。

就绪：`listen(0, host)` 的监听回调完成，且 `address()` 是 TCP 端口之后才 resolve。

返回：

- `server`：`node:http` 的 Server
- `port`：绑定到的端口号
- `baseUrl`：`http://<host>:<port>`（IPv6 主机会加方括号）
- `close`：主动关闭。可重复调用。

失败与回收：监听失败、中止，以及 `t.after`，都会关闭服务器。关闭顺序固定为先 `server.closeAllConnections()`，再 `server.close()`，避免 keep-alive 连接拖住测试进程退出。

## waitUntil

签名：

`waitUntil(predicate, opts?)`

- `predicate`：无参函数，可以是异步。返回真值则停止并返回该值；返回假值或抛错则继续轮询。
- `opts.timeoutMs`：总超时，默认 `2000`。非法或负数时用默认值。
- `opts.intervalMs`：两次尝试的间隔，默认 `20`。
- 超时抛出 `Error`，消息包含 `waitUntil timed out`。最后一次谓词错误挂在 `error.cause`。

## 回收顺序

1. `createTempDir` 先登记目录回收，并拦截同一测试上下文上之后的 `t.after`。
2. 这些后登记的钩子按登记顺序执行。
3. 钩子全部结束后，`createTempDir` 才删除临时目录。
4. `startLoopbackServer` 自己的钩子只做端口回收：`closeAllConnections()`，然后 `server.close()`。

因此目录删除一定发生在已登记钩子之后。先 `createTempDir`，再登记运行时销毁，再 `startLoopbackServer` 时，顺序是：销毁运行时、关闭端口、删除目录。先 `startLoopbackServer` 再登记其它 `t.after` 时，顺序是：关闭端口、其它钩子、删除目录。
