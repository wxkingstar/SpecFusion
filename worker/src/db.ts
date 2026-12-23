import type { Document } from '../../api/src/types.js';

export interface Env {
  INDEX_DB: D1Database;
  CONTENT_0: D1Database;
  CONTENT_1: D1Database;
  RATE_LIMITER: RateLimit;
  /** 与 Vercel 转发项目共用的密钥，用 wrangler secret 设置 */
  PROXY_SECRET?: string;
}

/** docs 表的一行；content 按需从分片库补上 */
export type DocRow = Document & { n: number; fts_rank?: number };

export const DOC_COLUMNS =
  'd.n, d.id, d.source_id, d.path, d.path_depth, d.title, d.api_path, d.dev_mode, d.doc_type, d.source_url, d.last_updated, d.synced_at';

export async function fillContent(env: Env, docs: DocRow[]): Promise<void> {
  const shards = [env.CONTENT_0, env.CONTENT_1];
  const contents = new Map<number, string>();
  await Promise.all(
    shards.map(async (db, shard) => {
      const ns = docs.map((d) => d.n).filter((n) => n % shards.length === shard);
      if (ns.length === 0) return;
      const { results } = await db
        .prepare(`SELECT n, content FROM contents WHERE n IN (${ns.map(() => '?').join(',')})`)
        .bind(...ns)
        .all<{ n: number; content: string }>();
      for (const row of results) contents.set(row.n, row.content);
    }),
  );
  for (const doc of docs) doc.content = contents.get(doc.n) ?? '';
}
