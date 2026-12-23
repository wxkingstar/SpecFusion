/**
 * 分词的纯逻辑部分，具体的中文切词函数由调用方传入：
 * Node 版用 nodejieba，worker/ 下的 Workers 版用 jieba-wasm。
 */
export type Cut = (text: string) => string[];

// 停用词集合
const STOP_WORDS = new Set([
  '的', '了', '是', '在', '有', '和', '与', '或', '等', '把',
  '被', '对', '不', '也', '都', '而', '及', '到', '从', '以',
]);

// 需要保护的 pattern（按优先级排列）：
// 1. URL（http(s)://...）
// 2. API 路径（/cgi-bin/message/send）
// 3. 英文标识符含 scope（contact:user.base:readonly, access_token, webhook）
// 4. 纯数字序列（错误码如 40001）
const PROTECTED_RE = /https?:\/\/[^\s]+|\/[a-zA-Z0-9_\-/.]+(?:\/[a-zA-Z0-9_\-/.]+)+|[a-zA-Z][a-zA-Z0-9_]*(?::[a-zA-Z0-9_.]+)*|\d+/g;

function isPunctuation(s: string): boolean {
  return /^[\s，。、；：？！\u201C\u201D\u2018\u2019（）【】《》—…·,.;:?!'"()\[\]{}<>~`@#$%^&*+=|\\\-_\r\n\t]+$/.test(s);
}

export function segmentText(text: string, cut: Cut): string {
  if (!text || !text.trim()) return '';

  const tokens: string[] = [];
  let lastIndex = 0;

  PROTECTED_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = PROTECTED_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      const chinesePart = text.slice(lastIndex, match.index);
      processChineseSegment(chinesePart, tokens, cut);
    }

    tokens.push(match[0]);
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    const chinesePart = text.slice(lastIndex);
    processChineseSegment(chinesePart, tokens, cut);
  }

  return tokens.join(' ');
}

function processChineseSegment(text: string, tokens: string[], cut: Cut): void {
  if (!text.trim()) return;

  const segments = cut(text);

  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    if (STOP_WORDS.has(trimmed)) continue;
    if (isPunctuation(trimmed)) continue;
    tokens.push(trimmed);
  }
}
