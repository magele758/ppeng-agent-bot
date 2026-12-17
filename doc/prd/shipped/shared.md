<!-- 本文件由 scripts/prd/build-catalog.mjs 生成，不要手改。改验收规格或技能说明后重新运行该脚本。 -->

## shared-chat-header
会话和群聊统一浮动顶部

群聊和普通会话的顶部也按这个方式统一一下，重复的按钮都收一收，保持整个 UI 一致

## shared-info-compact
共享信息紧凑入口

这里展示优化一下，太乱了，界面占用太多了

## shared-skill-exact-id
共享技能精确标识可加载

那你分多个Agent修复一下问题

## shared-test-support-and-spawn-gate
共享测试支撑与生产代码裸子进程启动门禁

建立共享测试支撑模块（含 README 契约）与生产目录裸 spawn TS AST 静态门禁。
参考共享 test-support 与 README 同步契约，以及静态 repo-checks（借鉴禁裸 spawn）。
共享测试支撑要统一回环端口的绑定、就绪、失败或取消时释放、以及测试结束后的回收。
样板测试改为使用这套支撑，断言保持不变。
公开导出必须写在说明文档里，改导出要同步改文档。
生产 TypeScript 里未经环境净化、且不在已写明理由的底层封装清单中的子进程启动要被静态检查拦住，并指出文件和行号。
当前仓库跑这道检查必须通过。
