# SpecFusion Workers 版

公开查询接口的 Cloudflare Workers + D1 实现，与 `api/` 的 Node 版接口一致，不含写入用的 `/api/admin/*`。
文档抓取仍写入本地的 `data/specfusion.db`，再用导入脚本把变化部分同步到 D1。

## 结构

- `src/`：Worker。查询识别、打分、摘要、分词规则直接引用 `api/src/services/` 里的共用模块
- `schema/index.sql`：索引库（元信息、全文索引、分类、错误码）
- `schema/content.sql`：正文库，按 `n % 2` 分成两片（D1 免费版单库上限 500 MB）
- `scripts/import.ts`：增量导入
- `proxy/`：Vercel 转发项目，只有一条转发规则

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

## 正式域名

`kingstar.xin` 的解析在阿里云，不迁到 Cloudflare，而 Workers 只接受托管在 Cloudflare 的域名，
所以 `api.specfusion.kingstar.xin` 先到 Vercel 项目 `specfusion-api`，再转发到 workers.dev 地址。
阿里云上只有一条 `A api.specfusion 76.76.21.21`。

转发时 Vercel 会带上 `PROXY_SECRET`，Worker 核对后才按 `x-vercel-forwarded-for` 里的用户 IP 限速。
两边的值必须一致，更换时都要更新，且 Vercel 侧要重新部署：

```bash
openssl rand -hex 32 | tr -d '\n' > /tmp/proxy_secret
npx wrangler secret put PROXY_SECRET < /tmp/proxy_secret
cd proxy
vercel link --project specfusion-api
vercel env rm PROXY_SECRET production --yes
vercel env add PROXY_SECRET production < /tmp/proxy_secret
vercel deploy --prod
rm /tmp/proxy_secret
```

限速计数由 Cloudflare 各机器分别累计，经转发后实际放行量会高于每分钟 60 次。
