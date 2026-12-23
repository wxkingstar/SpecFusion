import { formatSearchResults, sourceName } from '../../api/src/services/search-core.js';
import { generateSummary } from '../../api/src/services/summarizer.js';
import { DOC_COLUMNS, fillContent, type DocRow, type Env } from './db.js';
import { search } from './search.js';

interface SourceRow {
  id: string;
  name: string;
  doc_count: number;
  last_synced: string | null;
}

const markdown = (body: string, status = 200) =>
  new Response(body, { status, headers: { 'content-type': 'text/markdown; charset=utf-8' } });

const intParam = (value: string | null, fallback: number) =>
  parseInt(value || '', 10) || fallback;

export async function searchRoute(env: Env, params: URLSearchParams): Promise<Response> {
  const q = params.get('q');
  if (!q) return markdown('## 参数错误\n\n`q` 参数为必填项。', 400);

  const source = params.get('source') || undefined;
  const { results, totalCount, tookMs } = await search(env, {
    query: q,
    source,
    mode: params.get('mode') || undefined,
    limit: Math.min(Math.max(intParam(params.get('limit'), 5), 1), 20),
  });
  return markdown(formatSearchResults(q, results, source, totalCount, tookMs));
}

export async function docRoute(env: Env, id: string, params: URLSearchParams): Promise<Response> {
  const doc = await env.INDEX_DB.prepare(`SELECT ${DOC_COLUMNS} FROM docs d WHERE d.id = ?`)
    .bind(id)
    .first<DocRow>();
  if (!doc) return markdown(`## 文档未找到\n\n文档 ID \`${id}\` 不存在。`, 404);
  await fillContent(env, [doc]);

  if (params.get('summary') === 'true') {
    return markdown(
      generateSummary(doc.content, doc.id, doc.source_id, doc.title, doc.api_path ?? undefined),
    );
  }

  const header = [
    `<!-- source: ${doc.source_id} | path: ${doc.path} -->`,
    doc.source_url ? `<!-- source_url: ${doc.source_url} -->` : null,
    doc.last_updated ? `<!-- last_updated: ${doc.last_updated} -->` : null,
  ]
    .filter(Boolean)
    .join('\n');
  return markdown(header + doc.content);
}

async function getSources(env: Env): Promise<SourceRow[]> {
  const { results } = await env.INDEX_DB.prepare(
    'SELECT id, name, doc_count, last_synced FROM sources ORDER BY id',
  ).all<SourceRow>();
  return results;
}

export async function sourcesRoute(env: Env): Promise<Response> {
  const lines = [
    '## 已接入文档源',
    '',
    '| 平台 | source 参数 | 文档数量 | 最后同步 |',
    '|------|-----------|---------|---------|',
  ];
  for (const s of await getSources(env)) {
    lines.push(
      `| ${s.name} | ${s.id} | ${s.doc_count.toLocaleString('en-US')} | ${s.last_synced ?? '-'} |`,
    );
  }
  return markdown(lines.join('\n'));
}

export async function healthRoute(env: Env): Promise<Response> {
  const sources = await getSources(env);
  return Response.json({
    status: 'ok',
    sources,
    total_docs: sources.reduce((sum, s) => sum + s.doc_count, 0),
  });
}

export async function categoriesRoute(env: Env, params: URLSearchParams): Promise<Response> {
  const source = params.get('source');
  const { results } = await env.INDEX_DB.prepare(
    `SELECT source_id, category, cnt FROM categories
     ${source ? 'WHERE source_id = ?' : ''} ORDER BY source_id, cnt DESC`,
  )
    .bind(...(source ? [source] : []))
    .all<{ source_id: string; category: string; cnt: number }>();

  if (results.length === 0) {
    return markdown(`## 文档分类${source ? `（${sourceName(source)}）` : ''}\n\n暂无数据。`);
  }

  const lines: string[] = [];
  let current: string | undefined;
  for (const row of results) {
    if (row.source_id !== current) {
      if (current !== undefined) lines.push('');
      current = row.source_id;
      lines.push(`## ${sourceName(current)}（${current}）`, '', '| 分类 | 文档数量 |', '|------|---------|');
    }
    lines.push(`| ${row.category || '(根目录)'} | ${row.cnt} |`);
  }
  lines.push('');
  return markdown(lines.join('\n'));
}

export async function categoryDocsRoute(
  env: Env,
  source: string,
  category: string,
  params: URLSearchParams,
): Promise<Response> {
  const mode = params.get('mode');
  const limit = Math.min(intParam(params.get('limit'), 50), 100);
  // 用路径范围走 (source_id, path) 索引；'0' 是 '/' 的后一个字符
  const { results } = await env.INDEX_DB.prepare(
    `SELECT id, title, api_path, dev_mode FROM docs
     WHERE source_id = ? AND path >= ? AND path < ? AND (path = ? OR path >= ?)
     ${mode ? 'AND dev_mode = ?' : ''}
     ORDER BY path LIMIT ?`,
  )
    .bind(source, category, `${category}0`, category, `${category}/`, ...(mode ? [mode] : []), limit)
    .all<Pick<DocRow, 'id' | 'title' | 'api_path' | 'dev_mode'>>();

  if (results.length === 0) {
    return markdown(`## ${sourceName(source)} / ${category}\n\n该分类下暂无文档。`);
  }
  const lines = [
    `## ${sourceName(source)} / ${category}（共 ${results.length} 条）`,
    '',
    '| 标题 | 接口路径 | 模式 | 文档ID |',
    '|------|---------|------|--------|',
  ];
  for (const row of results) {
    const apiPath = row.api_path ? `\`${row.api_path}\`` : '-';
    lines.push(`| ${row.title} | ${apiPath} | ${row.dev_mode ?? '-'} | ${row.id} |`);
  }
  return markdown(lines.join('\n'));
}

export async function recentRoute(env: Env, params: URLSearchParams): Promise<Response> {
  const source = params.get('source');
  const days = Math.min(intParam(params.get('days'), 7), 90);
  const limit = Math.min(intParam(params.get('limit'), 20), 100);
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  const { results } = await env.INDEX_DB.prepare(
    `SELECT id, source_id, title, updated_at FROM docs
     WHERE updated_at >= ? ${source ? 'AND source_id = ?' : ''}
     ORDER BY updated_at DESC LIMIT ?`,
  )
    .bind(cutoff, ...(source ? [source] : []), limit)
    .all<{ id: string; source_id: string; title: string; updated_at: string }>();

  const label = source ? sourceName(source) : '全部';
  if (results.length === 0) {
    return markdown(`## 最近更新（来源：${label}，${days} 天内）\n\n暂无更新。`);
  }
  const lines = [
    `## 最近更新（来源：${label}，${days} 天内，共 ${results.length} 条）`,
    '',
    '| 标题 | 来源 | 更新时间 | 文档ID |',
    '|------|------|---------|--------|',
  ];
  for (const row of results) {
    lines.push(
      `| ${row.title} | ${sourceName(row.source_id)} | ${row.updated_at.slice(0, 10)} | ${row.id} |`,
    );
  }
  return markdown(lines.join('\n'));
}
