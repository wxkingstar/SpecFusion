/**
 * 把本地 specfusion.db 的变化部分导入 D1（索引库 + 两个正文分片）。
 *
 *   npm run import                    导入本地开发环境（.wrangler/state）
 *   npm run import -- --remote        导入线上 D1
 *   npm run import -- --limit 500     只处理每个源的前 N 篇（用于小规模试验，不删除线上文档）
 *
 * 源库路径用 DB_FILE 指定，默认 ../data/specfusion.db。
 * 按哈希比对，只写有变化的文档；中断或触发 D1 每日写入上限后，直接重跑即可续传。
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { add_word, cut } from 'jieba-wasm';
import { getPlatformProxy, unstable_readConfig } from 'wrangler';
import { segmentText } from '../../api/src/services/segment.js';
import type { Document } from '../../api/src/types.js';
import type { Env } from '../src/db.js';
import { loadUserDict } from '../src/userdict.js';

const { values: args } = parseArgs({
  options: { remote: { type: 'boolean' }, limit: { type: 'string' } },
});
const root = new URL('../', import.meta.url).pathname;
const perSource = args.limit ? Number(args.limit) : undefined;

// D1 限制：单条语句最多 100 个绑定参数；免费版每次调用最多 50 条语句
const MAX_PARAMS = 100;
const CHUNK_DOCS = 90;
const CHUNK_BYTES = 1_500_000;

loadUserDict(readFileSync(`${root}../scrapers/config/userdict.txt`, 'utf8'), (w) => add_word(w));
const tokenize = (text: string) => segmentText(text, (t) => cut(t, true));

let written = 0;

function insertAll(db: D1Database, sql: string, rows: unknown[][]): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];
  if (rows.length === 0) return statements;
  const perStatement = Math.floor(MAX_PARAMS / rows[0].length);
  const tuple = `(${rows[0].map(() => '?').join(',')})`;
  for (let i = 0; i < rows.length; i += perStatement) {
    const part = rows.slice(i, i + perStatement);
    statements.push(db.prepare(`${sql} VALUES ${part.map(() => tuple).join(',')}`).bind(...part.flat()));
  }
  return statements;
}

async function run(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  for (let i = 0; i < statements.length; i += 50) {
    const results = await db.batch(statements.slice(i, i + 50));
    for (const r of results) written += r.meta.rows_written;
  }
}

async function applySchema(db: D1Database, file: string): Promise<void> {
  const sql = readFileSync(`${root}schema/${file}`, 'utf8').replace(/--.*$/gm, '');
  await db.batch(sql.split(';').filter((s) => s.trim()).map((s) => db.prepare(s)));
}

/** 线上导入时给每个 D1 绑定加上 remote: true，写成临时配置 */
function configPath(): string {
  const base = `${root}wrangler.jsonc`;
  if (!args.remote) return base;
  const config = unstable_readConfig({ config: base });
  const path = `${root}wrangler.remote.json`;
  writeFileSync(
    path,
    JSON.stringify({
      name: config.name,
      account_id: config.account_id,
      compatibility_date: config.compatibility_date,
      d1_databases: config.d1_databases.map((d) => ({
        binding: d.binding,
        database_name: d.database_name,
        database_id: d.database_id,
        remote: true,
      })),
    }),
  );
  return path;
}

type LocalDoc = Document & { bytes: number };

const hashOf = (d: LocalDoc) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        d.path, d.path_depth, d.title, d.api_path, d.dev_mode, d.doc_type,
        d.source_url, d.last_updated, d.synced_at, d.content_hash,
      ]),
    )
    .digest('hex')
    .slice(0, 16);

async function main() {
  const local = new DatabaseSync(process.env.DB_FILE ?? `${root}../data/specfusion.db`, {
    readOnly: true,
  });
  const { env, dispose } = await getPlatformProxy<Env>({ configPath: configPath() });
  const shards = [env.CONTENT_0, env.CONTENT_1];

  try {
    await applySchema(env.INDEX_DB, 'index.sql');
    await Promise.all(shards.map((db) => applySchema(db, 'content.sql')));

    const remote = new Map<string, { n: number; hash: string }>();
    let maxN = 0;
    for (;;) {
      const { results } = await env.INDEX_DB.prepare(
        'SELECT n, id, hash FROM docs WHERE n > ? ORDER BY n LIMIT 20000',
      )
        .bind(maxN)
        .all<{ n: number; id: string; hash: string }>();
      if (results.length === 0) break;
      for (const r of results) remote.set(r.id, r);
      maxN = results[results.length - 1].n;
    }

    // 先只读元信息，正文等到要写时再取
    const meta = local
      .prepare(
        `SELECT id, source_id, path, path_depth, title, api_path, dev_mode, doc_type, source_url,
                last_updated, synced_at, content_hash, length(CAST(content AS BLOB)) AS bytes
         FROM documents ORDER BY rowid`,
      )
      .all() as unknown as LocalDoc[];
    const seenPerSource = new Map<string, number>();
    const docs = meta.filter((d) => {
      const count = (seenPerSource.get(d.source_id) ?? 0) + 1;
      seenPerSource.set(d.source_id, count);
      return perSource === undefined || count <= perSource;
    });

    // 新文档优先用它在本地库里的序号作 n：搜索只取 n 最小的 200 条候选，
    // 这样分批导入也不会打乱顺序。序号已被占用时才往后追加。
    const position = new Map(meta.map((d, i) => [d.id, i + 1]));
    const taken = new Set([...remote.values()].map((r) => r.n));
    let nextN = Math.max(maxN, meta.length);
    const assignN = (id: string) => {
      const preferred = position.get(id)!;
      return taken.has(preferred) ? ++nextN : preferred;
    };
    const changed = docs
      .map((doc) => ({ doc, hash: hashOf(doc), existing: remote.get(doc.id) }))
      .filter(({ hash, existing }) => existing?.hash !== hash)
      .map((c) => ({ ...c, n: c.existing?.n ?? assignN(c.doc.id) }));
    console.log(`本地 ${docs.length} 篇，线上 ${remote.size} 篇，需写入 ${changed.length} 篇`);

    const getContent = local.prepare('SELECT content FROM documents WHERE id = ?');
    let done = 0;
    while (done < changed.length) {
      const chunk: typeof changed = [];
      let bytes = 0;
      while (
        done + chunk.length < changed.length &&
        chunk.length < CHUNK_DOCS &&
        (chunk.length === 0 || bytes + changed[done + chunk.length].doc.bytes * 2 < CHUNK_BYTES)
      ) {
        const next = changed[done + chunk.length];
        bytes += next.doc.bytes * 2; // 正文 + 分词文本
        chunk.push(next);
      }
      const contents = chunk.map(({ doc }) => (getContent.get(doc.id) as { content: string }).content);

      // 正文先写、索引后写：索引里能查到的文档一定有正文
      await Promise.all(
        shards.map((db, shard) =>
          run(
            db,
            insertAll(
              db,
              'INSERT OR REPLACE INTO contents (n, content)',
              chunk.flatMap(({ n }, i) => (n % shards.length === shard ? [[n, contents[i]]] : [])),
            ),
          ),
        ),
      );

      const db = env.INDEX_DB;
      const deletes = chunk
        .filter((c) => c.existing)
        .map(({ n }) => db.prepare('DELETE FROM docs_api_fts WHERE rowid = ?').bind(n));
      // 同一批在一个事务里，docs 与 FTS 不会不一致；docs.hash 也因此可作为续传依据
      const statements = [
        ...deletes,
        ...insertAll(
          db,
          'INSERT OR REPLACE INTO docs_fts (rowid, title, content)',
          chunk.map(({ doc, n }, i) => [n, tokenize(doc.title), tokenize(contents[i])]),
        ),
        ...insertAll(
          db,
          'INSERT INTO docs_api_fts (rowid, api_path)',
          chunk.flatMap(({ doc, n }) => (doc.api_path ? [[n, doc.api_path]] : [])),
        ),
        ...insertAll(
          db,
          `INSERT OR REPLACE INTO docs (n, id, source_id, path, path_depth, title, api_path, dev_mode,
             doc_type, source_url, last_updated, synced_at, updated_at, hash)`,
          chunk.map(({ doc: d, n, hash }) => [
            n, d.id, d.source_id, d.path, d.path_depth, d.title, d.api_path, d.dev_mode,
            d.doc_type, d.source_url, d.last_updated, d.synced_at, d.last_updated ?? d.synced_at, hash,
          ]),
        ),
      ];
      const results = await db.batch(statements);
      for (const r of results) written += r.meta.rows_written;

      done += chunk.length;
      if (done % 2000 < chunk.length || done === changed.length) {
        console.log(`  ${done}/${changed.length} 篇，累计写入 ${written} 行`);
      }
    }

    if (perSource === undefined) await removeStale(env, shards, remote, new Set(docs.map((d) => d.id)));
    await writeSummaries(env, local);
    console.log(`完成，共写入 ${written} 行`);
  } finally {
    await dispose();
  }
}

async function removeStale(
  env: Env,
  shards: D1Database[],
  remote: Map<string, { n: number }>,
  keep: Set<string>,
): Promise<void> {
  const stale = [...remote].filter(([id]) => !keep.has(id)).map(([, { n }]) => n);
  if (stale.length === 0) return;
  // 抓取出错会让本地库骤减，误删后要重新占用写入额度才能恢复
  if (stale.length > remote.size * 0.05) {
    throw new Error(`待删除 ${stale.length} 篇，超过线上总数的 5%，已停止，请先核对本地库`);
  }
  console.log(`删除线上多余的 ${stale.length} 篇`);
  for (let i = 0; i < stale.length; i += 15) {
    const ns = stale.slice(i, i + 15);
    await run(
      env.INDEX_DB,
      ns.flatMap((n) =>
        ['DELETE FROM docs_fts WHERE rowid = ?', 'DELETE FROM docs_api_fts WHERE rowid = ?', 'DELETE FROM docs WHERE n = ?']
          .map((sql) => env.INDEX_DB.prepare(sql).bind(n)),
      ),
    );
    for (const n of ns) {
      await run(shards[n % shards.length], [
        shards[n % shards.length].prepare('DELETE FROM contents WHERE n = ?').bind(n),
      ]);
    }
  }
}

/** 重写 sources / categories / error_codes 中有变化的行 */
async function writeSummaries(env: Env, local: DatabaseSync): Promise<void> {
  const db = env.INDEX_DB;
  const sync = async (table: string, keys: string[], cols: string[], rows: unknown[][]) => {
    const all = [...keys, ...cols];
    const { results } = await db.prepare(`SELECT ${all.join(', ')} FROM ${table}`).all<Record<string, unknown>>();
    const keyOf = (row: unknown[]) => JSON.stringify(row.slice(0, keys.length));
    const current = new Map(results.map((r) => all.map((c) => r[c])).map((r) => [keyOf(r), r]));
    const wanted = new Set(rows.map(keyOf));
    const changed = rows.filter((r) => JSON.stringify(current.get(keyOf(r))) !== JSON.stringify(r));
    const gone = [...current].filter(([k]) => !wanted.has(k)).map(([, r]) => r.slice(0, keys.length));
    await run(db, [
      ...insertAll(db, `INSERT OR REPLACE INTO ${table} (${all.join(', ')})`, changed),
      ...gone.map((k) =>
        db.prepare(`DELETE FROM ${table} WHERE ${keys.map((c) => `${c} = ?`).join(' AND ')}`).bind(...k),
      ),
    ]);
  };
  const localRows = (sql: string) =>
    local.prepare(sql).all().map((r) => Object.values(r as Record<string, unknown>));

  // 数量按线上实际已导入的文档统计，分批导入期间也准确
  const { results: counts } = await db
    .prepare(
      `SELECT source_id, SUBSTR(path, 1, INSTR(path || '/', '/') - 1) AS category, COUNT(*) AS cnt
       FROM docs GROUP BY source_id, category`,
    )
    .all<{ source_id: string; category: string; cnt: number }>();
  const total = new Map<string, number>();
  for (const c of counts) total.set(c.source_id, (total.get(c.source_id) ?? 0) + c.cnt);

  await sync('sources', ['id'], ['name', 'last_synced', 'doc_count'],
    localRows('SELECT id, name, last_synced FROM sources').map((r) => [...r, total.get(r[0] as string) ?? 0]));
  await sync('categories', ['source_id', 'category'], ['cnt'], counts.map((c) => [c.source_id, c.category, c.cnt]));
  // 同一错误码在多个源里出现时取最早的一条，与 Node 版一致
  await sync('error_codes', ['code'], ['doc_id'],
    localRows('SELECT code, doc_id FROM error_codes WHERE id IN (SELECT MIN(id) FROM error_codes GROUP BY code)'));
}

await main();
