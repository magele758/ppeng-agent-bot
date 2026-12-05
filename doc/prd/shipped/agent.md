<!-- 本文件由 scripts/prd/build-catalog.mjs 生成，不要手改。改验收规格或技能说明后重新运行该脚本。 -->

## agent-as-folder-eval
Agent-as-folder path + eval default-on

Agent-as-folder + eval default-on minimal mergeable PR from origin/main.

## agent-feature-map
从用户说法查找功能实现和验证入口

产品功能的Map，用来同步一些信息，让各种coding-agent能更好的理解和修改项目
就是这个自动化测试的工具
功能地图，太简陋了吧？我之前没有完整功能的prd的文档列表吗？

## agent-learning-governance
纠错评测、技能验证、输入授权与事件调度

这4个点也都挺好，帮我全部实现，做完测试和审查后直接合并。

## agent-loop-overflow-resilience
长对话上下文溢出后能恢复且不丢记忆附录

长流对话在上游拒绝继续生成时，内核要能识别上下文溢出并做有界的强制压缩恢复，
同时溢出重试跳过记忆附录时不能把空附录写进正常轮次的准备缓存。
HTTP 413、payload too large、context window、context_length、Context length exceeded、
maximum context、prompt is too long、exceeds token limit 都要进入强制压缩恢复。
第一次压缩有推进但重试仍溢出时，最多再压缩一次；某次压缩没有推进则停止并报错，不能死循环。
跳过附录的溢出重试之后，下一次相同视图的正常准备仍要带上完整记忆附录。

## agent-skill-management
Agent 在对话中管理自身技能

然后这个共享skill、沉淀skill、修改skill、管理更新删除的能力，我想要agent也具备自己去操作的能力
