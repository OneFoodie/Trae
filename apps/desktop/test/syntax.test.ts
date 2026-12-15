import test from 'node:test';
import assert from 'node:assert/strict';
import {
  highlightCodeLines,
  languageForPath,
  splitHighlightedHtml,
} from '../src/syntax.ts';

test('syntax：highlight.js 行切分保留跨行 token 且不丢行数', () => {
  const code = [
    '// comment',
    'export async function demo(name: string) {',
    '  /* multi',
    '     line comment */',
    '  const tpl = `hi ${name}`;',
    '  return 42;',
    '}',
    '',
  ].join('\n');
  const lines = highlightCodeLines(code, languageForPath('src/demo.ts'));
  assert.equal(lines.length, code.split('\n').length);
  assert.match(lines[0] ?? '', /hljs-comment/);
  assert.match(lines[1] ?? '', /hljs-keyword/);
  assert.match(lines[1] ?? '', /hljs-title function_/);
  assert.match(lines[2] ?? '', /hljs-comment/);
  assert.match(lines[3] ?? '', /hljs-comment/);
  assert.match(lines[4] ?? '', /hljs-string/);
  assert.match(lines[5] ?? '', /hljs-number/);
});

test('syntax：语言识别与 HTML 转义安全', () => {
  assert.equal(languageForPath('src/main.cpp'), 'cpp');
  assert.equal(languageForPath('src/view.tsx'), 'typescript');
  assert.equal(languageForPath('src/server.py'), 'python');
  assert.equal(languageForPath('src/unknown.zzz'), undefined);
  const safe = highlightCodeLines('const x = "<img src=x onerror=alert(1)>";', 'typescript').join('\n');
  assert.equal(safe.includes('<img'), false);
  assert.match(safe, /&lt;img/);
  assert.deepEqual(splitHighlightedHtml('plain&amp;text'), ['plain&amp;text']);
});
