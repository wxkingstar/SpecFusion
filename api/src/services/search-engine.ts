import type { SearchOptions, SearchResult, Document, ErrorCode } from '../types.js';
import { getDb, findErrorCode, logSearch } from './doc-store.js';
import { tokenize } from './tokenizer.js';
import {
  computeScore,
  detectQueryType,
  rankRows,
  toSearchResults,
  type ScoredRow,
} from './search-core.js';

export { detectQueryType, formatSearchResults, generateSnippet } from './search-core.js';

// ---------------------------------------------------------------------------
// Error code search
// ---------------------------------------------------------------------------

export function searchErrorCode(code: string): {
  errorCode: ErrorCode | null;
  relatedDoc: Document | null;
} {
  const codeStr = code.replace(/^errcode\s*/i, '').trim();
  const ec = findErrorCode(codeStr);

  if (!ec) {
    return { errorCode: null, relatedDoc: null };
  }

  let relatedDoc: Document | null = null;
  if (ec.doc_id) {
    const db = getDb();
    relatedDoc =
      (db.prepare('SELECT * FROM documents WHERE id = ?').get(ec.doc_id) as Document | undefined) ??
      null;
  }

  return { errorCode: ec, relatedDoc };
}

// ---------------------------------------------------------------------------
// Main search
// ---------------------------------------------------------------------------

export function search(
  options: SearchOptions,
): { results: SearchResult[]; totalCount: number; tookMs: number } {
  const startTime = Date.now();
  const db = getDb();
  const { query, source, mode, limit: rawLimit = 5 } = options;
  const limit = Math.min(rawLimit, 20);
  const trimmedQuery = query.trim();

  if (!trimmedQuery) {
    return { results: [], totalCount: 0, tookMs: Date.now() - startTime };
  }

  const queryType = detectQueryType(trimmedQuery);
  let scoredRows: ScoredRow[] = [];

  // ----- 错误码搜索 -----
  if (queryType === 'error_code') {
    const codeStr = trimmedQuery.replace(/^errcode\s*/i, '').trim();
    const ec = findErrorCode(codeStr);

    if (ec) {
      // 如果有关联文档，取出来
      if (ec.doc_id) {
        const doc = db
          .prepare('SELECT * FROM documents WHERE id = ?')
          .get(ec.doc_id) as Document | undefined;
        if (doc) {
          scoredRows.push({ doc, score: 50 });
        }
      }

      // 即使没有关联文档，也把错误码信息作为结果
      if (scoredRows.length === 0) {
        // 搜索包含该错误码的文档
        const docs = db
          .prepare(
            `SELECT * FROM documents WHERE content LIKE ? ${source ? 'AND source_id = ?' : ''} ${mode ? 'AND dev_mode = ?' : ''} LIMIT ?`,
          )
          .all(
            ...[`%${codeStr}%`, ...(source ? [source] : []), ...(mode ? [mode] : []), limit].filter(
              (v) => v !== undefined,
            ),
          ) as Document[];

        for (const doc of docs) {
          scoredRows.push({ doc, score: 50 });
        }
      }
    }
  }

  // ----- API 路径搜索 -----
  else if (queryType === 'api_path') {
    const params: unknown[] = [`%${trimmedQuery}%`];
    let whereExtra = '';

    if (source) {
      whereExtra += ' AND source_id = ?';
      params.push(source);
    }
    if (mode) {
      whereExtra += ' AND dev_mode = ?';
      params.push(mode);
    }
    params.push(limit);

    const rows = db
      .prepare(
        `SELECT * FROM documents WHERE api_path LIKE ?${whereExtra} LIMIT ?`,
      )
      .all(...params) as Document[];

    for (const doc of rows) {
      scoredRows.push({ doc, score: 50 });
    }
  }

  // ----- 关键词搜索 (FTS5) -----
  else {
    // 查询端必须与索引端（scrapers 写入 tokenized_* 时）用同一种切分：
    // 下面拼出的 MATCH 表达式里空格是隐式 AND，一旦查询切出索引里不存在的
    // 子词（如 cutForSearch 把「自定义」切成「自定 定义 自定义」），整个 AND
    // 必然落空，返回 0 条。
    const tokenized = tokenize(trimmedQuery);
    const tokens = tokenized.split(/\s+/).filter(Boolean);

    if (tokens.length === 0) {
      const tookMs = Date.now() - startTime;
      logSearch(trimmedQuery, source, 0, undefined, tookMs);
      return { results: [], totalCount: 0, tookMs };
    }

    // FTS5 MATCH 语法：空格分隔 = 隐式 AND
    const matchExpr = tokens.join(' ');

    let whereExtra = '';
    const extraParams: unknown[] = [];
    if (source) {
      whereExtra += ' AND d.source_id = ?';
      extraParams.push(source);
    }
    if (mode) {
      whereExtra += ' AND d.dev_mode = ?';
      extraParams.push(mode);
    }

    try {
      const rows = db
        .prepare(
          // 这里不能加 ORDER BY bm25，也不能另跑一次精确计数：两者都要枚举
          // 全部命中行。生产 Pod 只有 512Mi 内存、数据库 1.9GB 在 PVC 网络
          // 存储上，page cache 装不下工作集，命中 3 万条的查询实测要 12s，
          // 而 better-sqlite3 是同步的，会把事件循环连同健康探针一起堵死。
          // 代价是候选集只是 rowid 最小的 200 条，排序质量和「共 N 条」都受限。
          `SELECT d.*, bm25(documents_fts) as fts_rank
           FROM documents_fts f
           JOIN documents d ON d.rowid = f.rowid
           WHERE documents_fts MATCH ?${whereExtra}
           LIMIT 200`,
        )
        .all(matchExpr, ...extraParams) as (Document & { fts_rank: number })[];

      for (const row of rows) {
        const { fts_rank, ...doc } = row;
        const score = computeScore(doc as Document, trimmedQuery, tokens, fts_rank);
        scoredRows.push({ doc: doc as Document, fts_rank, score });
      }
    } catch {
      // FTS5 MATCH 语法错误时 fallback 到 LIKE 搜索
      let whereExtra2 = '';
      const likeParams: unknown[] = [];
      for (const token of tokens) {
        whereExtra2 += ' AND (d.content LIKE ? OR d.title LIKE ?)';
        likeParams.push(`%${token}%`, `%${token}%`);
      }
      if (source) {
        whereExtra2 += ' AND d.source_id = ?';
        likeParams.push(source);
      }
      if (mode) {
        whereExtra2 += ' AND d.dev_mode = ?';
        likeParams.push(mode);
      }

      const rows = db
        .prepare(
          `SELECT d.* FROM documents d WHERE 1=1${whereExtra2} LIMIT 200`,
        )
        .all(...likeParams) as Document[];

      for (const doc of rows) {
        const score = computeScore(doc, trimmedQuery, tokens, undefined);
        scoredRows.push({ doc, score });
      }
    }
  }

  // 候选集封顶 200 条，所以命中很多时 totalCount 是下限而不是真实总数，
  // 详见上面 FTS 查询处的注释
  const { rows: ranked, totalCount } = rankRows(scoredRows, mode, limit);
  const results = toSearchResults(ranked, trimmedQuery);

  const tookMs = Date.now() - startTime;

  // 记录搜索日志
  logSearch(
    trimmedQuery,
    source,
    totalCount,
    results.length > 0 ? results[0].score : undefined,
    tookMs,
  );

  return { results, totalCount, tookMs };
}
