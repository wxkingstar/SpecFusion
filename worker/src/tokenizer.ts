import { initSync, cut, add_word } from 'jieba-wasm/web';
import wasm from '../node_modules/jieba-wasm/pkg/web/jieba_rs_wasm_bg.wasm';
import userDict from '../../scrapers/config/userdict.txt';
import { segmentText } from '../../api/src/services/segment.js';
import { loadUserDict } from './userdict.js';

// 在模块顶层加载词典（约 100 ms），算启动时间而不占单次请求的 CPU 额度
initSync({ module: wasm });
loadUserDict(userDict, (word) => add_word(word));

export function tokenize(text: string): string[] {
  return segmentText(text, (t) => cut(t, true)).split(' ').filter(Boolean);
}
