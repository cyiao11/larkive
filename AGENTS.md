# larkive

If asked to back up a Feishu or Lark account or open an existing archive rather than change code, follow [docs/runbook.md](docs/runbook.md).

- Keep raw API JSON on disk as source of truth; rebuild derived state from the archive.
- Never commit or paste real Feishu ids, names, messages, or secrets; keep archives outside git (`~/Larkive`).
- Never bypass `.githooks/pre-commit`.
- Verify changes with `npm run typecheck` and `npm test`.
