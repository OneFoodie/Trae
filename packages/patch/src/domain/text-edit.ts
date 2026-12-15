import { PatchError } from './errors.ts';

export interface TextEdit {
  oldText: string;
  newText: string;
  replaceAll?: boolean;
}

export interface TextEditResult {
  content: string;
  applied: number;
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let from = 0;
  while (true) {
    const idx = text.indexOf(needle, from);
    if (idx < 0) return count;
    count++;
    from = idx + needle.length;
  }
}

/** 顺序应用精确文本替换；匹配 0 次或存在歧义（未开启 replaceAll）时失败且不返回半成品。 */
export function applyTextEdits(content: string, edits: TextEdit[]): TextEditResult {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new PatchError('至少需要一个文本替换');
  }
  let current = content;
  let applied = 0;
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]!;
    if (edit.oldText.length === 0) {
      throw new PatchError(`第 ${i + 1} 个替换的 old_string 不能为空`);
    }
    const occurrences = countOccurrences(current, edit.oldText);
    if (occurrences === 0) {
      throw new PatchError(
        `第 ${i + 1} 个替换未找到匹配文本：${edit.oldText.slice(0, 80).replace(/\n/g, '\\n')}`,
      );
    }
    if (occurrences > 1 && !edit.replaceAll) {
      throw new PatchError(
        `第 ${i + 1} 个替换匹配到 ${occurrences} 处，存在歧义；请提供更多上下文或设置 replace_all`,
      );
    }
    if (edit.replaceAll) {
      current = current.split(edit.oldText).join(edit.newText);
      applied += occurrences;
    } else {
      const idx = current.indexOf(edit.oldText);
      current = current.slice(0, idx) + edit.newText + current.slice(idx + edit.oldText.length);
      applied += 1;
    }
  }
  return { content: current, applied };
}
