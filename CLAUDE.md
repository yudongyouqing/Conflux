# 仓库指南

## 治理与协作

- 发现新问题先查 issue（无匹配则新建），从最新 `dev` 切出 `<type>/<issue>-<slug>`（用 `feat` 而非 `feature`；worktree 放 `.worktrees/<branch>`），使用 Conventional Commits。
- **显式推送**：任何 push 前必须先在对话中告知分支与提交；拒绝权限即用户意图，禁止绕行。
- **分级合并**：无行为变更的 `docs`/`chore` PR 全绿后可自动合并；`feat`/`fix` PR 即使全绿也留给用户手动合并。
- PR 操作仅用 `gh` CLI；`dev -> main` 需用户确认；合并后清理本地分支。
- `AGENTS.md` 与 `CLAUDE.md` 同步维护（英/中并行）。

## 非自动化环境注意事项

- `npm run test:process-e2e -w apps/server` 需串行运行（并发套件负载会超出 2 秒进程探测超时）。
- 跨机 HTTP 访问需显式传 `-H 0.0.0.0`。
- 每个本地仓库执行一次 `npm run hooks:install` 即可在 `dev`/`main` 合并后自动清理旧残留并替换最新本地桌面包（`npm run refresh:desktop`；临时跳过可设 `CONFLUX_SKIP_POST_MERGE_REFRESH=1`）。
