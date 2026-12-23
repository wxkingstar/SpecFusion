# SpecFusion Workers 版

公开查询接口的 Cloudflare Workers + D1 实现，与 `api/` 的 Node 版接口一致，不含写入用的 `/api/admin/*`。
文档抓取仍写入本地的 `data/specfusion.db`，再用导入脚本把变化部分同步到 D1。

## 结构

- `src/`：Worker。查询识别、打分、摘要、分词规则直接引用 `api/src/services/` 里的共用模块
- `schema/index.sql`：索引库（元信息、全文索引、分类、错误码）
- `schema/content.sql`：正文库，按 `n % 2` 分成两片（D1 免费版单库上限 500 MB）
- `scripts/import.ts`：增量导入

中文分词用 `jieba-wasm`，切词结果与 `nodejieba` 略有不同，所以导入时会重新分词。
改动 `scrapers/config/userdict.txt` 后，要清空索引库重新全量导入，否则查询与索引的切词不一致。

## 本地运行

需要 Node 22 以上。

```bash
npm install
npm run import -- --limit 100   # 每个源导入 100 篇；去掉 --limit 为全量
npm run dev
```

在 git worktree 里要用 `DB_FILE` 指定源库路径。

## 部署

```bash
npx wrangler login
npx wrangler whoami             # 核对账号，把账号 ID 写进 wrangler.jsonc 的 account_id
npx wrangler d1 create specfusion-index
npx wrangler d1 create specfusion-content-0
npx wrangler d1 create specfusion-content-1
# 把三个 database_id 填进 wrangler.jsonc
npm run import -- --remote
npm run deploy
```

环境里有 `CLOUDFLARE_API_TOKEN` 时，wrangler 会优先用它而不是登录的账号，执行前先确认没有设置。

D1 免费版每天最多写入 10 万行，全量导入会分几天完成。脚本报超限后，等 UTC 零点额度重置再重跑，会从中断处继续。
