<div align="center">

# Larkive · 飞书备份与离线工作台

把飞书或 Lark 的聊天记录、附件、妙记和云文档备份到自己的电脑。断网后也能翻聊天、搜文档、听录音。

<a href="README.md"><kbd>&nbsp;<b>简体中文</b>&nbsp;</kbd></a>&nbsp;&nbsp;<a href="README.en.md"><kbd>&nbsp;English&nbsp;</kbd></a>

[**试用在线工作台**](https://cyiao11.github.io/larkive/zh/) · [用 AI 助手备份](#用-ai-助手备份) · [命令行与本地演示](#命令行与本地演示)

</div>

[![备份文件夹与 Larkive 离线工作台。点击试用中文演示。](docs/assets/overview.png)](https://cyiao11.github.io/larkive/zh/)

<p align="center">点击上图，用虚构数据体验工作台，无需登录飞书。</p>

准备退订飞书或注销账号？请在**还能访问资料时**完成备份，并在工作台的「备份状态」里检查有无遗漏。

## 用 AI 助手备份

把下面这段话发给本机的 Claude Code、Cursor 或 Codex。

```text
请用 https://github.com/cyiao11/larkive 备份我的飞书，按仓库里的 AGENTS.md 一步步做。
需要我在飞书里授权时，请等我确认。备份完成后，打开离线工作台。
```

使用 Lark 时，把提示中的「飞书」换成「Lark」。备份时需要联网，查看已下载的内容无需再登录。

只备份你有权保存的资料。使用公司账号时，即使管理员已批准应用，也要确认公司允许将资料保存在本机。

1. **创建自建应用。** 助手通过官方 [lark-cli](https://github.com/larksuite/cli) 发起创建。你在浏览器中确认，凭证由本机的 lark-cli 管理。
2. **检查权限并授权。** 助手引导你导入 [37 项只读数据权限](src/scopes.ts)，另用 `offline_access` 续期。公司账号可能需要管理员审批应用发布。Larkive 不申请发消息、改文档或删文件的权限。
3. **备份到本机。** `larkive backup` 把原始 JSON、文档导出件和媒体文件保存到 `~/Larkive`。备份中断后，在同一目录再次运行即可继续。再次备份时，Larkive 会跳过已保存的话题，可能漏掉后续回复。
4. **检查备份并回看。** `larkive open` 建立本地搜索索引，只在 `127.0.0.1` 提供工作台。打开“备份状态”，查看哪些内容已保存、哪些取不到。

## 能备份什么

| 来源 | 保存的内容 |
| --- | --- |
| 聊天 | 消息、话题、合并转发、卡片，以及图片、文件、语音和视频 |
| 妙记 | 录音、逐字稿和 AI 纪要 |
| 云文档 | 文档、表格、多维表格、幻灯片和知识库 |
| 其他 | 日程、任务、置顶和标记 |

[飞书免费版](https://www.feishu.cn/hc/zh-CN/articles/543065627076)和 [Lark Starter](https://www.larksuite.com/hc/en-US/articles/230210240259-introduction-to-lark-pro-and-enterprise-features) 对可查看的历史消息有时间限制。实际备份范围取决于账号权限和平台接口。首次备份前已无法访问的内容，Larkive 无法找回。

原图、录音和导出的文档也可以直接从备份文件夹打开。

## 离线工作台

**按会话翻聊天。** 图片、文件和话题回复保留在原来的对话里。点击消息搜索结果，就能回到原对话。

![活动群聊和展开的话题回复](docs/assets/chat.png)

**一次搜索，回到原文。** 按 `Ctrl K` 或 `⌘ K`，同时搜索消息、妙记逐字稿和云文档。点击逐字稿搜索结果，播放器会跳到那句话。播放时逐字稿跟着滚动。

<p>
  <img src="docs/assets/search.png" width="49%" alt="搜索结果按消息、妙记和云文档分组">
  <img src="docs/assets/minutes.png" width="49%" alt="妙记播放器、同步逐字稿和 AI 纪要">
</p>

**已有备份？** 打开备份目录里的 `HOW_TO_OPEN.html` 查看打开方法，或在已安装 Larkive 的电脑上运行 `larkive open --archive "备份目录"`。换电脑时请带上整个备份文件夹。若文件仅存于网盘，请先下载到本机再断网。

## 隐私与使用须知

- 归档可能包含他人的消息、声音和个人信息。请妥善保管归档和本机搜索索引。备份前请检查目标文件夹是否会同步到云端。
- Larkive 通过 lark-cli 从飞书或 Lark 读取内容，直接写到本机。lark-cli 的请求可能包含版本号和所用助手的名称。
- AI 助手可以看到命令输出，例如授权链接、本地路径、进度和错误信息。不要公开日志或登录链接。想自行操作，可以按下方步骤在终端运行。
- 飞书免费版的自建应用共用企业每月的 API 调用额度。大规模备份前请先与管理员确认。

## 命令行与本地演示

需要 Git 和 Node.js 22.18 或更新版本。先下载源码并安装依赖。

```sh
git clone https://github.com/cyiao11/larkive.git
cd larkive
npm ci
```

想先用虚构数据试用，运行以下两条命令。按 `Ctrl C` 关闭工作台。

```sh
node src/cli.ts demo ../larkive-demo --lang zh
node src/cli.ts open --archive ../larkive-demo --lang zh
```

首次备份飞书账号时，依次运行以下命令。Lark 账号请给登录命令加上 `--brand lark`。

```sh
node src/cli.ts doctor
node src/cli.ts login --json
```

首次检查可能提示尚未配置应用。运行登录命令后，打开终端给出的链接。若返回 `enable_scopes`，按提示导入 `scopes_import` 中的权限，发布应用版本并等待审批。再运行一次登录命令完成授权。登录成功后运行以下命令。

```sh
node src/cli.ts backup
node src/cli.ts verify
node src/cli.ts open --lang zh
```

`backup --no-media` 跳过聊天媒体和妙记录音。请同时检查失败记录，`verify` 显示完成时仍可能有无法下载的文件。

---

[![CI](https://github.com/cyiao11/larkive/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/cyiao11/larkive/actions/workflows/ci.yml) · [MIT 许可证](LICENSE) · [私下报告安全问题](SECURITY.md)

Larkive 是独立开源项目，与飞书、Lark 及其运营公司无关联，未获其认可或赞助。飞书、Feishu 和 Lark 是各自权利人的商标，仅用于说明兼容性。
