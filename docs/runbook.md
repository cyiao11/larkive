# Back up Feishu or Lark with larkive

Runbook for an AI assistant backing up a person's Feishu or Lark account. Run every command as `node src/cli.ts ...` inside the clone; the person only opens links you send, approves in Feishu/Lark, or scans a QR code. Write in the person's language.

## Rules

- Never run `lark-cli` directly; larkive runs it read-only.
- Keep the archive outside every git repository (default `~/Larkive`, never inside this clone).
- Never commit, upload, paste, or quote archive contents unless the person asks. Do not open archive files to explain `permanent_failures`.
- Never start `login` while `backup` runs (a new login replaces credentials and aborts the backup).
- Send login links only to the person.

## Open an existing archive

If the person already has an archive folder and only wants to browse or search it, no Feishu login is needed. Run `npm install` if `node_modules` is missing, skip `doctor` and `login`, and start `open --archive <dir>` as in Long-running commands below. On Dropbox, iCloud, or OneDrive folders with online-only files, note that the first launch downloads text files on demand while media waits until opened.

## Setup and loop

Requires Node.js 22.18 or newer (`node --version`), then `npm install`.

Start with `node src/cli.ts doctor --json`. Every `--json` command prints one JSON object on stdout (`ok`, `status`, `message`, `next`, optional `user_action`) and logs progress on stderr. Repeat until `next` is `null`:

1. If `user_action` is present, put `user_action.url` on its own first line, translate `user_action.instruction` into 1 to 2 sentences (preserving any `scopes_import` JSON verbatim), end your turn, and wait for the person before running `next`.
2. Otherwise run `next` (substituting `node src/cli.ts` for `larkive`).
3. If `next` is `null` and `ok` is `false`, or the exact same `message` repeats twice with no change, stop and report `message`.

Use `--brand lark` on the first `login --no-wait --json` if the person uses Lark (`larksuite.com`); ask once if unclear. Give `login --resume <handle> --json` a timeout of at least 2 minutes.

## Long-running commands

Run `backup` and `open` in the background with stdout/stderr outside the clone:

```sh
nohup node src/cli.ts backup --json > ~/larkive-backup.json 2> ~/larkive-backup.log &
nohup node src/cli.ts open --lang en --json > ~/larkive-open.json 2> ~/larkive-open.log &
```

Use `--lang zh` for Chinese conversations and `--archive <dir>` when the person chooses another folder. Check progress with `tail -n 1 ~/larkive-backup.log` and share brief progress updates with the person while waiting. When `~/larkive-backup.json` is non-empty, follow its `next`. If reruns repeatedly hit a monthly API quota error, stop and tell the person to resume next month. When `~/larkive-open.json` is non-empty, send its `user_action.url`, note where the archive lives, summarize `permanent_failures`, and note that the workbench stays up while `pid` runs.
