/**
 * 搜索的纯逻辑部分（查询识别、打分、去重、格式化），不依赖数据库。
 * Node 版 API 和 worker/ 下的 Cloudflare Workers 版共用。
 */
import type { SearchResult, Document } from '../types.js';

// ---------------------------------------------------------------------------
// Source name mapping
// ---------------------------------------------------------------------------

const SOURCE_NAME_MAP: Record<string, string> = {
  wecom: '企业微信',
  feishu: '飞书',
  dingtalk: '钉钉',
  taobao: '淘宝开放平台',
  xiaohongshu: '小红书',
  douyin: '抖音电商开放平台',
  'wechat-miniprogram': '微信小程序',
  'wechat-shop': '微信小店',
  pinduoduo: '拼多多开放平台',
  youzan: '有赞开放平台',
  'wechat-pay': '微信支付',
  alipay: '支付宝开放平台',
  jd: '京东商家开放平台',
  shein: 'SHEIN开放平台',
  dewu: '得物开放平台',
  'volcengine-ecs': '火山引擎云服务器',
  volcengine: '火山引擎',
  bailian: '阿里云百炼',
  weaver: '泛微 e-teams 开放平台',
  beisen: '北森 iTalent 开放平台',
};

export function sourceName(sourceId: string): string {
  return SOURCE_NAME_MAP[sourceId] ?? sourceId;
}

// ---------------------------------------------------------------------------
// Query type detection
// ---------------------------------------------------------------------------

export function detectQueryType(query: string): 'error_code' | 'api_path' | 'keyword' {
  const trimmed = query.trim();

  // 纯数字 或 errcode \d+ 模式 → 错误码
  if (/^\d+$/.test(trimmed) || /^errcode\s*\d+$/i.test(trimmed)) {
    return 'error_code';
  }

  // 以 / 开头，或包含 /cgi-bin/ 或 /open-apis/ → API 路径
  if (trimmed.startsWith('/') || /\/cgi-bin\//.test(trimmed) || /\/open-apis\//.test(trimmed)) {
    return 'api_path';
  }

  return 'keyword';
}

// ---------------------------------------------------------------------------
// Snippet generation
// ---------------------------------------------------------------------------

export function generateSnippet(content: string, query: string, maxLength = 200): string {
  if (!content) return '';

  // 清理 Markdown 标记和多余空白
  const cleaned = content
    .replace(/[#*`\[\]()>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length <= maxLength) return cleaned;

  // 尝试找到查询词首次出现的位置
  const lowerContent = cleaned.toLowerCase();
  const lowerQuery = query.toLowerCase().trim();

  let pos = lowerContent.indexOf(lowerQuery);

  // 如果完整查询没找到，尝试用第一个词
  if (pos === -1) {
    const firstWord = lowerQuery.split(/\s+/)[0];
    if (firstWord) {
      pos = lowerContent.indexOf(firstWord);
    }
  }

  if (pos === -1) {
    // 没找到匹配，返回开头
    return cleaned.slice(0, maxLength) + '...';
  }

  // 计算截取范围，让匹配词居中
  const halfLen = Math.floor(maxLength / 2);
  let start = Math.max(0, pos - halfLen);
  let end = Math.min(cleaned.length, start + maxLength);

  // 如果 end 到底了，往前调 start
  if (end === cleaned.length) {
    start = Math.max(0, end - maxLength);
  }

  let snippet = cleaned.slice(start, end);

  if (start > 0) snippet = '...' + snippet;
  if (end < cleaned.length) snippet = snippet + '...';

  return snippet;
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

export interface ScoredRow {
  doc: Document;
  fts_rank?: number;
  score: number;
}

export function computeScore(
  doc: Document,
  originalQuery: string,
  tokens: string[],
  ftsRank: number | undefined,
): number {
  let score = 0;

  const titleLower = (doc.title ?? '').toLowerCase();
  const queryLower = originalQuery.toLowerCase().trim();

  // title 完全包含原始查询 → +20
  if (queryLower && titleLower.includes(queryLower)) {
    score += 20;
  }

  // title 中分词 token 匹配比例 × 5
  if (tokens.length > 0) {
    let matched = 0;
    for (const token of tokens) {
      if (titleLower.includes(token.toLowerCase())) {
        matched++;
      }
    }
    score += (matched / tokens.length) * 5;
  }

  // FTS5 bm25 rank × 1（bm25 返回负数，取绝对值）
  if (ftsRank !== undefined) {
    score += Math.abs(ftsRank);
  }

  // doc_type = 'api_reference' → +3
  if (doc.doc_type === 'api_reference') {
    score += 3;
  }

  // 时效性加分
  if (doc.last_updated) {
    const now = new Date().toISOString();
    const diffMs = new Date(now).getTime() - new Date(doc.last_updated).getTime();
    const diffDays = diffMs / (1000 * 60 * 60 * 24);
    if (diffDays <= 30) {
      score += 3;
    } else if (diffDays <= 90) {
      score += 1;
    }
  }

  // path_depth 减分
  score -= (doc.path_depth ?? 1) * 0.5;

  return score;
}

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

export interface RankedRow extends ScoredRow {
  otherModes?: string[];
}

/** 按得分排序；未指定 mode 时按 title+api_path 去重，其余 mode 合并到 otherModes */
export function rankRows(
  scoredRows: ScoredRow[],
  mode: string | undefined,
  limit: number,
): { rows: RankedRow[]; totalCount: number } {
  const sorted = [...scoredRows].sort((a, b) => b.score - a.score);
  if (mode) return { rows: sorted.slice(0, limit), totalCount: sorted.length };

  const seen = new Map<string, { row: RankedRow; modes: string[] }>();
  for (const sr of sorted) {
    const key = `${sr.doc.title}\0${sr.doc.api_path ?? ''}`;
    const existing = seen.get(key);
    if (existing) {
      if (sr.doc.dev_mode) existing.modes.push(sr.doc.dev_mode);
    } else {
      seen.set(key, { row: { ...sr }, modes: [] });
    }
  }

  const deduped = [...seen.values()].map(({ row, modes }) => {
    const unique = [...new Set(modes)].filter((m) => m !== row.doc.dev_mode);
    if (unique.length > 0) row.otherModes = unique;
    return row;
  });
  return { rows: deduped.slice(0, limit), totalCount: deduped.length };
}

export function toSearchResults(rows: RankedRow[], query: string): SearchResult[] {
  return rows.map(({ doc, score, otherModes }) => ({
    id: doc.id,
    source_id: doc.source_id,
    title: doc.title,
    path: doc.path,
    api_path: doc.api_path,
    dev_mode: doc.dev_mode,
    other_modes: otherModes,
    doc_type: doc.doc_type,
    source_url: doc.source_url,
    last_updated: doc.last_updated,
    snippet: generateSnippet(doc.content, query),
    score: Math.round(score * 100) / 100,
  }));
}

// ---------------------------------------------------------------------------
// Format results as Markdown
// ---------------------------------------------------------------------------

export function formatSearchResults(
  query: string,
  results: SearchResult[],
  source: string | undefined,
  totalCount: number,
  tookMs: number,
): string {
  const sourceLabel = source ? sourceName(source) : '全部';

  if (results.length === 0) {
    const header = `## 搜索结果：${query}（来源：${sourceLabel}，共 0 条，耗时 ${tookMs}ms）`;
    const lines = [header, '', '暂无结果。建议：', ''];
    if (source) {
      lines.push(`- 当前限定了来源 \`${source}\`，尝试去掉 source 参数搜索全部平台`);
    }
    if (query.length > 4) {
      lines.push('- 关键词较长，尝试只保留核心功能名');
    }
    lines.push('- 换用同义词或不同表述');
    lines.push('- 查看已接入文档源：`GET /api/sources`');
    lines.push('- 浏览文档分类：`GET /api/categories`');
    return lines.join('\n');
  }

  const lines: string[] = [
    `## 搜索结果：${query}（来源：${sourceLabel}，共 ${totalCount} 条，耗时 ${tookMs}ms）`,
    '',
  ];

  results.forEach((r, i) => {
    lines.push(`### ${i + 1}. ${r.title} [score: ${r.score}]`);
    const modeLabel = r.dev_mode ?? '-';
    const modeExtra = r.other_modes?.length ? `（另见：${r.other_modes.join(', ')}）` : '';
    lines.push(
      `- 来源：${sourceName(r.source_id)} | 模式：${modeLabel}${modeExtra} | 路径：${r.path}`,
    );
    if (r.api_path) {
      lines.push(`- 接口：\`${r.api_path}\``);
    }
    lines.push(`- 摘要：${r.snippet}...`);
    lines.push(`- 文档ID：${r.id}`);
    if (r.source_url) {
      lines.push(`- 原文：${r.source_url}`);
    }
    if (r.last_updated) {
      lines.push(`- 更新：${r.last_updated}`);
    }
    lines.push('');
  });

  return lines.join('\n');
}
