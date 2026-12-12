<div align="center">

# Larkive · Lark and Feishu backup + offline workbench

Save chats, attachments, Minutes, and docs to your computer. Browse chats, search docs, and play recordings offline.

<a href="README.md"><kbd>&nbsp;简体中文&nbsp;</kbd></a>&nbsp;&nbsp;<a href="README.en.md"><kbd>&nbsp;<b>English</b>&nbsp;</kbd></a>

[**Try the live demo**](https://cyiao11.github.io/larkive/en/) · [Back up with an AI assistant](#back-up-with-an-ai-assistant) · [CLI and local demo](#cli-and-local-demo)

</div>

[![A local backup folder and the Larkive offline workbench. Open the English demo.](docs/assets/en/overview.png)](https://cyiao11.github.io/larkive/en/)

<p align="center">Click the image to explore the workbench with sample data. No sign-in required.</p>

Changing plans or closing an account? Back up **while you still have access** and check **Backup** in the workbench for missing files. Larkive can only save content you still have access to.

## Back up with an AI assistant

Send this prompt to Claude Code, Cursor, or Codex on your computer.

```text
Back up my Lark account with https://github.com/cyiao11/larkive
Follow AGENTS.md step by step. Wait for me to approve access in Lark.
Open the offline workbench when the backup finishes.
```

For Feishu, replace “Lark” with “Feishu” in the prompt. Backups require an internet connection. You can read downloaded content without signing in again.

Back up only data you have permission to keep. Even if an admin approves the app, check that your organization also allows you to keep local copies.

1. **Create a custom app.** Your assistant starts the official [lark-cli](https://github.com/larksuite/cli). You confirm in your browser. The CLI manages credentials on your computer.
2. **Review and approve access.** Your assistant helps you import [37 read-only data permissions](src/scopes.ts). Larkive also requests `offline_access` to renew access. Your organization may require an admin to approve the app. Larkive requests no permission to send messages, edit docs, or delete files.
3. **Save a local copy.** `larkive backup` writes raw JSON, exported docs, and media to `~/Larkive`. Run it again in the same folder to resume an interrupted backup. Later runs skip previously saved threads and may miss new replies.
4. **Check your backup.** `larkive open` builds a local search index and serves the workbench only on `127.0.0.1`. Open **Backup** to see what was saved and what could not be retrieved.

## What it saves

| Source | Contents |
| --- | --- |
| Chats | Messages, threads, merged forwards, cards, images, files, voice messages, and videos |
| Minutes | Recordings, transcripts, and AI notes |
| Docs | Documents, Sheets, Base, Slides, and wikis |
| Other | Calendar events, tasks, pins, and flags |

[Lark Starter](https://www.larksuite.com/hc/en-US/articles/230210240259-introduction-to-lark-pro-and-enterprise-features) and [Feishu Basic](https://www.feishu.cn/hc/en-US/articles/255316448091) limit how far back you can view messages. Coverage depends on your permissions and the platform APIs. You can open images, recordings, and exported documents directly from the backup folder.

## Offline workbench

**Browse by conversation.** See images, files, and thread replies alongside the original messages. Select a message in search results to see it in context.

![A group conversation with the selected thread open](docs/assets/en/chat.png)

**Search across sources.** Press `Ctrl K` or `⌘ K` to find messages, Minutes transcripts, and docs together. Select a transcript result to jump to that point in the recording. The transcript scrolls as the audio plays.

<p>
  <img src="docs/assets/en/search.png" width="49%" alt="Results grouped by messages, Minutes, and docs">
  <img src="docs/assets/en/minutes.png" width="49%" alt="Minutes playback with a synchronized transcript and AI notes">
</p>

**Already have a backup?** Open `HOW_TO_OPEN.html` inside the archive for instructions or, if you have the CLI installed, run `larkive open --archive "path to archive"`. To switch computers, copy the entire folder. Download any cloud-only files before going offline.

## Privacy and responsible use

- The archive can contain other people's messages, voices, and personal information. Protect the archive and the local search index. Check whether your destination folder syncs to a cloud service.
- Larkive uses lark-cli to read data from Lark or Feishu and writes it directly to your computer. Requests may include the CLI version and the name of your assistant.
- An AI assistant can see command output, including sign-in links, local paths, progress, and error details. Keep logs and sign-in links private. You can also run the commands yourself.
- On Feishu's free plan, custom apps share the organization's monthly API allowance. Check with your admin before a large backup.

## CLI and local demo

Install Git and Node.js 22.18 or later. Download the source and install its dependencies.

```sh
git clone https://github.com/cyiao11/larkive.git
cd larkive
npm ci
```

To try the workbench with sample data, run these commands. Press `Ctrl C` to stop the workbench.

```sh
node src/cli.ts demo ../larkive-demo --lang en
node src/cli.ts open --archive ../larkive-demo --lang en
```

For your first Lark backup, run the following commands in order. For Feishu, omit `--brand lark`.

```sh
node src/cli.ts doctor
node src/cli.ts login --json --brand lark
```

The first check may report that you have no app yet. Open the link from the login command. If the result says `enable_scopes`, import the permissions in `scopes_import`, publish the app version, and wait for approval. Run the login command again to authorize access. After signing in, run these commands.

```sh
node src/cli.ts backup
node src/cli.ts verify
node src/cli.ts open --lang en
```

Use `backup --no-media` to skip chat media and Minutes recordings. Review the failure list even if `verify` reports a complete archive. Some files may still be unavailable.

---

[![CI](https://github.com/cyiao11/larkive/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/cyiao11/larkive/actions/workflows/ci.yml) · [MIT license](LICENSE) · [Report a vulnerability privately](SECURITY.md)

Larkive is an independent open-source project with no affiliation, endorsement, or sponsorship from Feishu, Lark, or their operators. Feishu, Lark, and 飞书 are trademarks of their respective owners. The names identify supported services.
