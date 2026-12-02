# 发版流程

`docs/` 同时是仓库的文档目录和 GitHub Pages 站点根目录，DSH 的「插件 → 发现」从这里读索引。
发布方式：**Deploy from a branch**，Branch `master`，Folder **`/docs`**。

- `docs/index.json`：format 1 的插件市场索引，由 `scripts/publish-market-index.mjs` 生成，**不要手改**。
- `docs/pkg/dsh-multi-server-monitor-<版本>.tgz`：每个版本的安装包，给访问不了 github.com 的用户直链安装。
- `docs/icons/dsh-multi-server-monitor.png`：索引条目引用的 256 px 图标。
- `docs/releases/<tag>.md`：GitHub Release 的正文，由 `release.yml` 读取。
- `docs/index.html`：给人看的落地页。
- `docs/.nojekyll`：让 Pages 跳过 Jekyll，避免文件名被改写。

索引地址：<https://xdlg93.github.io/dsh-multi-server-monitor/index.json>

## 标准流程

```sh
# 1. 改代码，更新 CHANGELOG.md 与 package.json 的 version
# 2. 跑测试
node --test test/*.test.js

# 3. 打包（保留旧版本的 tgz，只新增本版）
node scripts/pack-release.mjs

# 4. 写 Release 正文
#    新建 docs/releases/vX.Y.Z.md

# 5. 提交
git add -A
git commit -m "feat: ..."

# 6. 打 tag（注释 tag，正文用第 4 步的文件）
git tag -a vX.Y.Z -F docs/releases/vX.Y.Z.md

# 7. 推送代码与 tag —— 这一步会触发 Release 工作流
git push origin master vX.Y.Z

# 8. 生成市场索引，固定到刚推的 commit
node scripts/publish-market-index.mjs --commit "$(git rev-parse vX.Y.Z)"

# 9. 校验索引里的 tgz 与 sha256 一致
node scripts/verify-index-digests.mjs

# 10. 提交并推送索引
git add docs/index.json
git commit -m "chore: publish X.Y.Z in the plugin market index"
git push origin master
```

## 顺序上的两个硬约束

### 一、tag 之前，工作流必须已在默认分支上

GitHub 只在 **tag 指向的 commit 里的工作流文件已存在于默认分支**时才触发 tag 推送。
如果 `release.yml` 和第一个 tag 在同一次推送里首次出现，**那次 tag 不会触发工作流**。

`v0.0.1` 就是这么丢的：tag 打在 `742526e`，而 `release.yml` 正是在这个 commit 里首次加入，
结果 Release 一直没建。`v0.0.2` 时工作流已在仓库里，就正常了。

补救：在 Actions 页面手动 **Run workflow**，填上缺失的 tag。

### 二、打包脚本只认本次新增的文件

`pack-release.mjs` 早期版本用 `endsWith('.tgz')` 兜底匹配产物，当 pnpm 输出名与目标名不一致时，
会误拿上一版的包去 rename，**把旧版本的 tarball 覆盖掉**。`0.0.2` 发布时踩到，`0.0.1.tgz` 被删。

现在改为：打包前后各扫一次目录，只接受本次新增的文件，找不到就报错而不是猜。
如果旧包还是丢了，用 `git checkout docs/pkg/<旧包>` 恢复。

## 分支名

仓库默认分支是 **`master`**。

- `ci.yml` 监听 `master` 与 `main`
- `release.yml` 监听 `master` 与 `main`（`docs/releases/**` 路径）

早期 `release.yml` 只写了 `main`，导致「改 notes 刷新 Release」这条路径从未生效。
两个分支名都留着，以后改默认分支不会再踩。

## Release 由 Actions 发布

本地没有 GitHub token，Release 不手工创建，由 `release.yml` 用 runner 自带的 `GITHUB_TOKEN`
（`contents: write`）发布：

- 推送 `v*` tag → 发布该 tag 的 Release
- 改动 `docs/releases/**` → 刷新其中列出的所有 Release 正文（补写历史版本说明时用，不必重打 tag）
- Actions 页面手动 **Run workflow** → 填已有 tag 重跑；留空则刷新全部

正文取 `docs/releases/<tag>.md`，不存在时用 GitHub 自动生成的变更说明。
附件自动上传 `docs/pkg/<tag 对应的 tgz>`，并删掉名称不匹配的其他附件，
保证一个 Release 只有一个安装包。

## 安装渠道

索引里每个版本同时提供两条通道：

```sh
# git 通道（默认，pnpm 直接 clone github.com）
dsh plugin --profile web install git+https://github.com/xdlg93/dsh-multi-server-monitor.git#vX.Y.Z

# tarball 通道（网络访问不了 github.com 时用）
dsh plugin --profile web add https://xdlg93.github.io/dsh-multi-server-monitor/pkg/dsh-multi-server-monitor-X.Y.Z.tgz
```

`tgzSha256` 是 tarball 通道唯一的完整性校验，所以第 9 步的校验不能跳过。

## 排障

| 现象 | 原因 | 处理 |
|---|---|---|
| tag 推了但没 Release | 工作流文件不在 tag 之前的默认分支上 | Actions 页手动 Run workflow 填该 tag |
| 旧版本 tgz 不见了 | 打包脚本误覆盖（已修） | `git checkout docs/pkg/<旧包>` |
| 线上索引 404 | Pages 未开启或指向错误目录 | Settings → Pages → Deploy from branch / `master` / `/docs` |
| 索引 sha256 与线上不符 | 改了包没重新生成索引 | 重跑第 8、9 步 |
| CI 红在 `verify-index-digests` | 索引里的 sha 与 `docs/pkg` 里的文件不一致 | 重跑第 8 步 |
