# 测试抖动预防

异步单测在本地和 PR 单次执行全绿，仍可能在 Linux 并发分片里偶发失败。本文给出一次真实事故、写测试时必须遵守的四条规范，以及合入前的压测护栏。

相关文档：[TESTING.md](TESTING.md)、[CI.md](CI.md#flaky-单测策略)。

## 真实事故复盘（CI Run 49110600330）

`packages/core/test/bot-context-graph-fork-room.test.ts` 在本地与 PR 单次执行全部通过。合入 `main` 后，CI Run `49110600330` 的 Linux 并发分片以 **1/3024** 失败。

失败点在 `waitUntil`，同一处叠了两条经典竞态：

1. **完成判据在测试开始前已经为真。** 用例先 `markSessionContextGraphSynced(...)`，此时 `contextGraphSyncedAt` 已经是字符串。`waitUntil` 再等 `typeof metadata.contextGraphSyncedAt === 'string'`，条件立刻成立，根本没有等到本轮 fork join 把时间戳刷新。
2. **只等 mock server 收包，不等客户端结算。** `requests.some((request) => request.path?.includes('/ingest-artifacts'))` 在服务端记下请求后就为真。客户端还要读完响应、fail-open / 落盘、写 coordinator note、打 `cg_compaction` trace。Linux 分片上这几步更慢，测试已经结束并触发 `t.after`：`server.close()`、`store.db.close()`。随后客户端回调打到已关闭的 store / 连接，表现为偶发失败。

本地和单次 PR 跑得快，收包后的落盘往往赶在 `t.after` 之前完成，所以看起来全绿。并发分片把窗口拉开后，竞态才露出来。

错误写法：

```ts
markSessionContextGraphSynced(store, parent.id); // contextGraphSyncedAt 已置位
await waitUntil(
  () => parentNotes(store, parent.id).includes('【子代理完成】')
    && typeof store.getSession(parent.id)?.metadata?.[CONTEXT_GRAPH_SYNCED_AT_KEY] === 'string'
    && requests.some((request) => request.path?.includes('/ingest-artifacts')),
  'fork join ingest',
);
```

正确写法：先记下 `before`，等客户端副作用，而不是 mock 收包：

```ts
const before = store.getSession(parent.id)?.metadata?.[CONTEXT_GRAPH_SYNCED_AT_KEY];
await waitUntil(
  () => parentNotes(store, parent.id).includes('【子代理完成】')
    && store.getSession(parent.id)?.metadata?.[CONTEXT_GRAPH_SYNCED_AT_KEY] !== before
    && traces.some((event) => event.kind === 'cg_compaction' && event.payload.phase === 'fork_join'),
  'fork join ingest settled',
);
```

## 四条硬规范（写异步测试必守）

### 1. 永远等客户端最终副作用结算

`waitUntil` / 轮询的完成条件必须是**被测客户端**已经做完的事：`emitTrace`、终态字段变化、目标 Promise resolve、落盘后的列表长度。

禁止只等 mock server 收到请求：

```ts
// 禁止：服务端收包 ≠ 客户端结算
await waitUntil(() => requests.length > 0, 'server saw request');

// 正确：等客户端 trace / 终态
await waitUntil(
  () => traces.some((event) => event.kind === 'cg_compaction' && event.payload.phase === 'fork_join'),
  'client settled',
);
```

HTTP 测试里，`await fetch(...)` 再 `await response.text()` 才算这一次调用结算。不要在 `fetch` 尚未读完 body 时关 server。

### 2. 严禁拿测试前置已为真的条件当完成判据

若 setup 已经写入某个字段，就不能再用「该字段存在」判断本轮完成。要验证刷新时，先记 `before`，再断言 `after !== before`；或者从**未同步**初态开始等第一次写入。

```ts
const before = session.metadata?.contextGraphSyncedAt;
await waitUntil(
  () => store.getSession(id)?.metadata?.contextGraphSyncedAt !== before,
  'timestamp refreshed',
);
```

### 3. 失败路径同样要等客户端 fail-open 结算

500 / timeout / abort 不能在 mock 回完错误后立刻结束测试。客户端还要走 fail-open：写 note、保持旧时间戳、打失败 trace。这些没完成就触发 `t.after`，清理会和仍在飞的回调打架。

```ts
await waitUntil(
  () => parentNotes(store, parent.id).includes('note survives graph 500')
    && parseConcurrentForks(store.getSession(parent.id)?.metadata)[0]?.status === 'idle'
    && traces.some((event) => event.kind === 'cg_compaction' && event.payload.ok === false),
  'fail-open settled',
);
assert.equal(store.getSession(parent.id)?.metadata?.[CONTEXT_GRAPH_SYNCED_AT_KEY], syncedAt);
```

`runSession()` resolve 也不等于后台 hook 结束。Git checkpoint 经 `mergeKernelHookRegistries` 接入时，子 registry 的 `onEvent` 可能仍在写 ref；完成判据应是 `listGitCheckpoints(...)` 达到期望长度，而不是会话函数返回。

### 4. 临时目录走 `createTempDir`，`process.env` 必须精确复原

```js
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

test('example', async (t) => {
  const dir = createTempDir(t, 'example-');
  const previous = process.env.CONTEXT_GRAPH_URL;
  process.env.CONTEXT_GRAPH_URL = 'http://127.0.0.1:9';
  t.after(() => {
    if (previous === undefined) delete process.env.CONTEXT_GRAPH_URL;
    else process.env.CONTEXT_GRAPH_URL = previous;
  });
});
```

`createTempDir(t, prefix)` 要求 `t.after`，并在测试结束后删目录。`node:test` 的 `t.after` 按注册顺序执行（FIFO），所以：

- 先 `createTempDir`、再注册 `store.close()` / `runtime.destroy()` 时，目录可能先被删掉；
- `runtime.destroy()` 是 async，必须在测试函数的 `finally` 里 `await runtime.destroy()`，等它完成后再让 `t.after` 删目录；
- 改过的 `process.env` 键在 `t.after` 里按原值恢复，原先不存在的键要 `delete`。

硬编码过短的等待（几百毫秒到数秒）在 GitHub Actions Linux runner 上容易误伤。等待上限按慢机器留余量；超时要失败并带上实际观测值，禁止超时后把未达标状态当成通过。

## 系统性门禁护栏

`scripts/ci/changed-tests-flake-guard.mjs` 已接入 `scripts/ci/quick-gate.mjs`：

- 只对**本次新增或改动**的快速单测连跑 **3** 轮；
- 未改单测时零开销跳过；
- 任一轮失败即阻断 quick-gate。

这和 release gate 里 `scripts/ci/retry-failed-tests.mjs` 的「失败文件重跑一次」不是同一件事：前者在合入前主动压测改动过的测试，后者处理已经失败的文件。flaky 默认仍判红，见 [CI.md](CI.md#flaky-单测策略)。

本地高频复现：

```bash
node scripts/ci/changed-tests-flake-guard.mjs --files packages/core/test/bot-context-graph-fork-room.test.ts --repeats 20
```

针对本轮加固过的 daemon / git-checkpoint 测试：

```bash
for i in $(seq 1 20); do
  node --test --experimental-strip-types \
    apps/daemon/test/context-graph-http.test.ts \
    packages/core/test/git-checkpoints.test.js \
    packages/core/test/git-checkpoints-runtime.test.js || exit 1
done
```
