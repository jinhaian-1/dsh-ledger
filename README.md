# ThinkAid（dsh-think-aid）

一个辅助思考插件：DSH 重灌历史时，会先看到刚才说过的话。

> ⚠ 本插件所创建的历史记录文件是只读的。为保证插件正常运行，请不要更改历史记录文件里的内容；若执意修改，后果自负。
>
> 额外提醒：首次授权失败的，请点击「重载 DSH 会话历史」，再次进行授权。

## 功能

- **实时记录** — 插件运行期间会记录 DSH 会话窗口里的每一轮对话。
- **历史记录** — 插件记录的内容的存储地方。
- **临时记录** — DSH 重灌历史时，会先看到的内容。
- **自动去重** — 同一条消息不会重复记录。

## 临时记录的具体内容

1. 用户的原文
2. DSH 的理解 + 应该做的事情
3. 所动的文件 + 动文件的目的

## 文件

| 文件 | 干什么 |
|---|---|
| `index.js` | 插件本体：挂在会话事件上，每轮落一行、去重、新窗口注入最近几行 |
| `client.js` | 插件详情页的设置界面：提醒开关、阈值、临时记录条数、重载历史 |
| `ledger.mjs` | 命令行：`show / query / add / progress / void / settle`，手动查账、补账 |
| `settings.html` | 设置页原型，浏览器直接打开（改它和 `client.js` 两处） |
| `preview.html` | 账本界面演示（原型） |
| `locale/en.json`、`locale/zh.json` | 插件面板的标题与简介 |
| `icon.png` | 插件面板图标 |
| `cordis.patch.yml` | 把插件插进 profile 层栈的 patch |
| `package.json` | 包名、版本、入口 |

## 用法

装好、重启 DSH 之后，平时不用管它：

```text
插件详情页点一次「重载 DSH 会话历史」（首次授权）
正常聊天            每轮自动落一行到 .dsh-ledger/ledger-*.jsonl
开新窗口 / 重灌历史   第一条消息前自动带上最近几行，知道刚才在做什么
重载或导入          同一句话不会记第二遍（自动去重）
```

手动查账：

```sh
node ledger.mjs show
node ledger.mjs query "关键词"
```

手动补一条账或改判（可选）：

```sh
node ledger.mjs add --text "……" --summary "以后拿什么话能找到它" --keywords "a,b" --level fact --src "history.jsonl:123"
node ledger.mjs progress m-xxxx --gap "现在差什么" --why "依据"
node ledger.mjs void m-xxxx --why "这条记错了"
node ledger.mjs settle
```

目标也是一条账，不是配置文件：改目标追加 `progress` 行，原目标不动；结算不碰目标。

`summary` 不是摘要，是检索口：按「以后可能拿什么说法找它」来写，同义词、口语说法都塞进去。检索时字面不中，会拿新信息的概括去撞这一栏。

历史记录文件默认 `<会话工作区>/.dsh-ledger/ledger.jsonl`，用 `DSH_LEDGER_DIR` 可强制换位置。

## 安装（给别人用）

以下按 DSH 桌面版（Windows）写的；别的系统把路径换掉就行。

```text
1. 拿到插件目录（三选一）
   有 git：   git clone https://github.com/Jinhaian-1/DSH-Ledger.git
   没有 git： 仓库页 Code → Download ZIP，解压到任意目录
   只要装好的：从 https://github.com/Jinhaian-1/DSH-Ledger/releases/tag/v0.1.0
              下载 dsh-ledger-0.1.0.tgz，直接跳到第 2 步，装它（见下）

2. 装进 DSH
   打开 DSH → 插件 → 安装，安装源填这个目录的路径，选 link:
   或者命令行：dsh plugin --profile <你的 profile> add "<这个目录的完整路径>"
   用 tgz 的话：dsh plugin --profile <你的 profile> add "<dsh-ledger-0.1.0.tgz 的完整路径>"
              （tgz 装的是拷贝，不是 link:，之后改源码不会即时生效）

3. 重启 DSH

4. 首次使用
   插件详情页点一次「重载 DSH 会话历史」，同意授权
```

提醒：

- 插件只写本地文件，不联网，也不额外调用模型。
- 历史记录文件是只读的，别手动改。
- 首次授权点了「稍后」或失败：再点一次「重载 DSH 会话历史」。
- 只在 DSH 里用，不跨模型、不组队。

## 本地开发（改代码即时生效）

```powershell
# 1. 在 profile 的 package.json 里用 link: 登记依赖
#    加一行："dsh-ledger": "link:<插件目录的完整路径>"

# 2. 在 profile 目录里装一次依赖（本地链接，不复制文件）
pnpm install

# 3. 重启 DSH
```

注意两点：

- **只在 `bundles` 里加名字不算装好**：插件面板会显示 `installed=false`，重启也不会加载。依赖里必须真的有这个包。
- **本地开发用 `link:`，别用 `file:`**：`file:` 会按 `package.json` 的 `files` 白名单复制文件，改动不会同步回源码目录。

## 验证

```powershell
# 工作区里的记录目录
Get-ChildItem "<你的会话工作区>\.dsh-ledger"

# 聊一句后，看最后三行
Get-Content "<你的会话工作区>\.dsh-ledger\ledger-*.jsonl" -Tail 3

# 插件面板里能搜到 ThinkAid，开关是开的
```

发一句话，记录文件里多一行 `{"op":"add", ..., "by":"dsh-ledger"}`，就算通了。再开个新窗口，看第一条消息前有没有带上最近几行。

## 卸载

1. 在 DSH 插件面板里卸载；或者从 profile 的 `dependencies` 和 `bundles` 里删掉 `dsh-ledger`，再跑一次 `pnpm install`
2. 重启 DSH
3. 如果手动拆 `node_modules` 里的链接，只能用：

   ```cmd
   cmd /c rmdir "<profile 目录>\node_modules\dsh-ledger"
   ```

   **别用 `Remove-Item -Recurse` 删这个链接**：它是目录链接（Junction），会顺着链接进到源码目录，把插件的文件一起删掉。
   提醒：
   - 卸载前先关掉 DSH，免得还有窗口在写记录。
   - 历史记录（工作区的 `.dsh-ledger/`）不会跟着卸载删掉。要留就留着；要删先另存一份，再手动删目录。
