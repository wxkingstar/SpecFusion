/**
 * 把自定义词典加进 jieba-wasm。Worker 和导入脚本都用它，两端词典必须一致，
 * 否则查询会切出索引里没有的词，FTS5 的隐式 AND 会让结果恒为 0 条。
 * 不传词频，由 jieba 自动取能保证该词不被切开的值。
 */
export function loadUserDict(text: string, addWord: (word: string) => unknown): void {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    addWord(trimmed.split(/\s+/)[0]);
  }
}
