# Little Orbit (`app_little_orbit`)

儿童成长档案、疫苗医疗、身高体重与双城升学看板 PWA，挂载于 `/app_little_orbit/`。

- **数据来源与存储**：基于共享 `/family/family-db.js`（sql.js），在浏览器本地以 SQLite 模型读写，并通过分片事件日志同步至 `jonathanzhuxh/meta_family` 仓库（`little_orbit/events/`）。
- **离线与缓存**：Service Worker（`sw.js`）仅缓存应用外壳静态资源，严格绕过 `/private/`、`/family/` 及敏感接口；支持随时在同步面板导出 `.sqlite` 数据库或 5 份 Markdown 备份。
- **手机端回写**：在家庭空间「账号与同步设置」配置 `meta_family` 专属 Fine-Grained PAT 后，增删改会自动同步至对应成员分片。
