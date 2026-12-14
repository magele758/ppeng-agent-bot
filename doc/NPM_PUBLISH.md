# npm 自动发布

只发布已经在 npm 上公开的两个包：`@mage-ai-lab/api-types`、`@mage-ai-lab/agent-loop`。其它 `@ppeng/*` 包不会上传。

对照 [magele758/hyper-vibekanban](https://github.com/magele758/hyper-vibekanban) 的 `publish.yml` / `pre-release.yml`：GitHub OIDC 可信发布，`id-token: write`，`npm publish --provenance --access public`，运行前把 npm 升到 11.12.0（可信发布需要 npm >= 11.5.1）。不使用长期 `NPM_TOKEN`。

## 工作流做什么

文件：`.github/workflows/publish-npm.yml`（Actions 里的名字是 **Publish npm**）。

1. **推送 tag `npm-v*`**（正式发版走这条）：tag 形如 `npm-v0.1.2`，指向已经把版本写进 `package.json` 的那次提交。工作流按仓库里已提交的版本编译、打包、校验后发布，不读取手动运行的输入，也不会再改版本号。该版本已经在 npm 上就跳过，不失败。tag 和两个公开包的版本对不上时，选择步骤立刻失败，不会进入后面的 release gate。发布跑完后挂一个 **GitHub pre-release**，并附上 `npm-dist/*.tgz`。pre-release 不会再次触发本工作流。普通分支 push 和 pull request **不**触发。
2. **手动**：Actions → Publish npm → Run workflow。`dry_run` 为 true 时只预览 bump 并打包，不发布。`republish` 不改版本，按当前已提交的 `package.json` 发。`version_type` 为 `patch` / `minor` / `major` 且 `dry_run` 为 false 时，选择步骤立刻失败：受保护的 `main` 不能由本工作流推送（GH006）。正确做法是先在 PR 里 bump 并合入，再推 tag，见下一节。Cursor 里的 GitHub App token 没有 `actions:write`，不能这样手动触发。
3. **正式 Release**：tag 以 `npm-v` 开头、且 Release 被标成正式版（不是 pre-release）时再跑一次。版本已经在 npm 上就跳过，用来重试。
4. 普通分支 push、pull request、预发布、桌面安装包用的 `v*` / `desktop-v*` Release **不发布**。桌面 `v*` Release 仍会启动这个工作流，但选择步骤会直接跳过，不会跑 release gate，也不会上传。
5. 真正上传之前必须通过 release gate。dry run 也不绕过。
6. tag 推送和正式 Release 在版本已存在时跳过。两个公开包版本不一致时 `republish` 失败。

发新版本：

```bash
node scripts/bump-public-packages.mjs patch   # 或 minor / major
# 打开 PR，合入 main
git tag npm-v<ver> && git push origin npm-v<ver>
```

不要让工作流 `git push origin HEAD:main`。分支保护会以 GH006 拒绝这次推送。

和参考项目的差别：那边用 `v*`，并用 `remote-*` / `relay-*` 排除镜像发布。本仓库的 `v*` 已经用来打桌面安装包，所以 npm tag 用 `npm-v*`。

`agent-loop@0.1.1` 已经在 npm 上（2026-09-18 的旧 tarball），不能原样再发。仓库里这两个包的版本以当前 `package.json` 为准。在包含该版本的提交上推送对应的 `npm-v<version>` 即可发布。

## 雷鹏需要做的事

1. 用 npm 上这两个包的维护者账号在浏览器登录 [npmjs.com](https://www.npmjs.com)（当前维护者是 magele758）。这是为了保存 Trusted Publisher，不是为了把 token 放进 GitHub。
2. **不要**新建 GitHub secret `NPM_TOKEN`。工作流不读它。仓库里如果已经有这个 secret，可以留着，也可以删掉。
3. 给**每个**包各加一条 Trusted Publisher（缺一个，那个包就会发布失败）：
   - `@mage-ai-lab/api-types`
   - `@mage-ai-lab/agent-loop`
   打开包页面 → **Settings** → **Trusted Publisher** → **GitHub Actions** → Set up connection：
   - Repository：`magele758/ppeng-agent-core`
   - Workflow filename：`publish-npm.yml`（只写文件名）
   - Environment name：留空（工作流没有使用 GitHub Environment）
4. 发新版本时不要指望工作流往 `main` 推提交。在 PR 里运行 `node scripts/bump-public-packages.mjs <patch|minor|major>`，合入后再 `git tag npm-v<ver> && git push origin npm-v<ver>`。已经合入的版本可以用手动 `republish`，或直接推对应 tag。
5. Cursor 项目里的 `gh` 是 GitHub App（`ghs_` token），能推 tag，不能 `workflow_dispatch`。发布做法：把版本提交进要发布的提交，再 `git push origin npm-v<version>`。例如两个包都是当前 `package.json` 里的版本时，推送 `npm-v` 加上该版本。版本已在 npm 上则这次运行跳过。把该 tag 的 GitHub Release 从 pre-release 改成正式版仍会再跑一次，同样已存在则跳过。
6. 这两个包已经在 npm 上，**不需要**为了「让 Trusted Publisher 能保存」再手动发一版。也不要手动重发 `0.1.1`。成功后 npm 上应出现与仓库 `package.json` 一致的 `@mage-ai-lab/api-types` 和 `@mage-ai-lab/agent-loop` 版本。
7. 只有在自己电脑上发布时才需要 `npm login`，然后 `pnpm run publish:npm`。CI 不走这条路。
