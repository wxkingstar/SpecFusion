import {
  computeScore,
  detectQueryType,
  rankRows,
  toSearchResults,
  type ScoredRow,
} from '../../api/src/services/search-core.js';
import type { SearchOptions, SearchResult } from '../../api/src/types.js';
import { DOC_COLUMNS, fillContent, type DocRow, type Env } from './db.js';
import { tokenize } from './tokenizer.js';

const quote = (token: string) => `"${token.replaceAll('"', '""')}"`;

/** 在指定的 FTS 表里取 rowid 最小的一批命中文档，rowid 顺序与 Node 版一致 */
async function match(
  env: Env,
  table: 'docs_fts' | 'docs_api_fts',
  expr: string,
  { source, mode, limit, rank }: { source?: string; mode?: string; limit: number; rank?: boolean },
): Promise<DocRow[]> {
  const params: unknown[] = [expr];
  let where = '';
  if (source) {
    where += ' AND d.source_id = ?';
    params.push(source);
  }
  if (mode) {
    where += ' AND d.dev_mode = ?';
    params.push(mode);
  }
  const { results } = await env.INDEX_DB.prepare(
    `SELECT ${DOC_COLUMNS}${rank ? `, bm25(${table}) AS fts_rank` : ''}
     FROM ${table} JOIN docs d ON d.n = ${table}.rowid
     WHERE ${table} MATCH ?${where}
     LIMIT ?`,
  )
    .bind(...params, limit)
    .all<DocRow>();
  return results;
}

async function findCandidates(
  env: Env,
  query: string,
  filter: { source?: string; mode?: string },
  limit: number,
): Promise<ScoredRow[]> {
  const type = detectQueryType(query);

  if (type === 'error_code') {
    const code = query.replace(/^errcode\s*/i, '').trim();
    const ec = await env.INDEX_DB.prepare('SELECT doc_id FROM error_codes WHERE code = ?')
      .bind(code)
      .first<{ doc_id: string | null }>();
    if (!ec) return [];

    const doc =
      ec.doc_id &&
      (await env.INDEX_DB.prepare(`SELECT ${DOC_COLUMNS} FROM docs d WHERE d.id = ?`)
        .bind(ec.doc_id)
        .first<DocRow>());
    const docs = doc ? [doc] : await match(env, 'docs_fts', quote(code), { ...filter, limit });
    return docs.map((d) => ({ doc: d, score: 50 }));
  }

  if (type === 'api_path') {
    // unicode61 按符号切分路径；末尾加 * 做前缀匹配，等价于 LIKE '%/a/b%'
    if (!/[\p{L}\p{N}]/u.test(query)) return [];
    const docs = await match(env, 'docs_api_fts', `${quote(query)} *`, { ...filter, limit });
    return docs.map((d) => ({ doc: d, score: 50 }));
  }

  // 只含符号的 token 在 FTS5 里是空短语，会让整个 AND 落空
  const tokens = tokenize(query).filter((t) => /[\p{L}\p{N}]/u.test(t));
  if (tokens.length === 0) return [];
  const docs = await match(env, 'docs_fts', tokens.map(quote).join(' '), {
    ...filter,
    limit: 200,
    rank: true,
  });
  return docs.map((doc) => ({ doc, score: computeScore(doc, query, tokens, doc.fts_rank) }));
}

export async function search(
  env: Env,
  { query, source, mode, limit = 5 }: SearchOptions,
): Promise<{ results: SearchResult[]; totalCount: number; tookMs: number }> {
  const start = Date.now();
  const trimmed = query.trim();
  const candidates = trimmed ? await findCandidates(env, trimmed, { source, mode }, limit) : [];
  const { rows, totalCount } = rankRows(candidates, mode, limit);
  // 正文只用来生成摘要，排序完再取，避免把 200 篇全文读进内存
  await fillContent(env, rows.map((r) => r.doc as DocRow));
  return { results: toSearchResults(rows, trimmed), totalCount, tookMs: Date.now() - start };
}
