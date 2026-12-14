# Little Orbit (`app_little_orbit`)

私人端到端加密儿童成长与待办看板 PWA，挂载于 `/app_little_orbit/`。

- **数据来源**：5 个明文 Markdown 文件存放于 `jonathanzhuxh/meta_obsidian/app/little_orbit/`（`profile.md`、`tasks.md`、`health.md`、`journal.md`、`education.md`，可在 Obsidian 中直接查看/编辑）。
- **加密发布**：通过 `meta_obsidian/.github/workflows/sync-little-orbit.yml` 使用公钥 `orbit-key.json` 加密生成 `orbit-data.enc.json`。
- **手机端回写**：在私人领域 `Profile`（`/private/settings/`）配置统一的 Obsidian 回写 PAT 后，手机端增删改会自动回写对应的单个 Markdown 文件并触发加密重建。
