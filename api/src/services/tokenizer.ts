import nodejieba from 'nodejieba';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { segmentText } from './segment.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let initialized = false;

/**
 * 查找 userdict.txt 的路径。
 * 优先使用环境变量 USERDICT_PATH，否则按相对路径查找 scrapers/config/userdict.txt。
 */
function resolveUserDictPath(): string {
  if (process.env.USERDICT_PATH) {
    return process.env.USERDICT_PATH;
  }

  // 从 api/src/services/ 向上查找
  const candidates = [
    path.resolve(__dirname, '../../scrapers/config/userdict.txt'),     // 源码运行: api/src/services/ → api/ → 项目根 → scrapers/config/
    path.resolve(__dirname, '../../../scrapers/config/userdict.txt'),   // dist 运行: api/dist/ → api/ → 项目根 → scrapers/config/
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return '';
}

/**
 * 初始化分词器，加载自定义词典。
 * API 端与 scraper 端使用同一份词典，保证分词一致性。
 */
export function initTokenizer(userDictPath?: string): void {
  if (initialized) return;

  const dictPath = userDictPath ?? resolveUserDictPath();

  const loadOptions: { userDict?: string } = {};
  if (dictPath) {
    loadOptions.userDict = dictPath;
  }

  nodejieba.load(loadOptions);
  initialized = true;
}

/**
 * 对文本进行分词，返回空格分隔的 token 字符串。
 *
 * 索引端（scrapers 写入 tokenized_title / tokenized_content）和查询端
 * （search-engine 拼 FTS5 MATCH 表达式）必须共用这一个函数。FTS5 里空格是
 * 隐式 AND，查询一旦切出索引中不存在的 token，整条查询就会落空返回 0 条 ——
 * 曾用 cutForSearch 做查询端分词，把「自定义」切成「自定 定义 自定义」，
 * 而索引里只有「自定义」，导致所有含此类复合词的查询恒为 0 条。
 *
 * 要提高召回率只能两端同时改，不能只改一端。
 *
 * 测试用例：
 *   "发送应用消息" → "发送 应用消息"（"应用消息"为自定义词典词条）
 *   "access_token" → "access_token"
 *   "/cgi-bin/message/send" → "/cgi-bin/message/send"
 *   "调用该接口可以向指定的用户发送应用消息"
 *     → "调用 该 接口 可以 向 指定 用户 发送 应用消息"（去掉"的"）
 */
export function tokenize(text: string): string {
  if (!initialized) initTokenizer();
  return segmentText(text, (t) => nodejieba.cut(t));
}
