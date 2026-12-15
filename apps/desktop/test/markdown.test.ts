import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseInlineMarkdown,
  parseMarkdown,
  type MarkdownCodeBlock,
  type MarkdownHeadingBlock,
  type MarkdownListBlock,
  type MarkdownParagraphBlock,
  type MarkdownTableBlock,
} from '../src/markdown.ts';

test('Markdown 块解析：标题、段落、行内格式与代码块', () => {
  const blocks = parseMarkdown(
    '# 标题\n\n你好 **加粗** 和 `code`，还有 *斜体* 与 ~~删除~~。\n\n```ts\nconst a = 1 < 2;\nconsole.log(a);\n```',
  );
  assert.equal(blocks.length, 3);
  const heading = blocks[0] as MarkdownHeadingBlock;
  assert.equal(heading.type, 'heading');
  assert.equal(heading.level, 1);

  const paragraph = blocks[1] as MarkdownParagraphBlock;
  assert.equal(paragraph.type, 'paragraph');
  const kinds = paragraph.children.map((node) => node.type);
  assert.ok(kinds.includes('strong'));
  assert.ok(kinds.includes('code'));
  assert.ok(kinds.includes('em'));
  assert.ok(kinds.includes('del'));

  const code = blocks[2] as MarkdownCodeBlock;
  assert.equal(code.type, 'code');
  assert.equal(code.language, 'ts');
  assert.equal(code.code, 'const a = 1 < 2;\nconsole.log(a);');
});

test('Markdown 列表：无序/有序、任务与嵌套列表', () => {
  const list = parseMarkdown(
    '- 第一项\n- [x] 已完成\n  - 子项\n1. 有序项',
  )[0] as MarkdownListBlock;
  assert.equal(list.type, 'list');
  assert.equal(list.ordered, false);
  assert.equal(list.items.length, 2);
  assert.equal(list.items[1]!.checked, true);
  assert.equal(list.items[1]!.sublists.length, 1);
  assert.equal(list.items[1]!.sublists[0]!.type, 'list');

  const ordered = parseMarkdown('1. 一\n2. 二')[0] as MarkdownListBlock;
  assert.equal(ordered.ordered, true);
  assert.equal(ordered.items.length, 2);
});

test('Markdown 表格、引用、分隔线与行内链接安全过滤', () => {
  const blocks = parseMarkdown(
    '| 名称 | 值 |\n| :--- | ---: |\n| A | **1** |\n\n> 引用内容\n\n---\n\n[安全](https://example.com) [危险](javascript:alert(1))',
  );
  const table = blocks[0] as MarkdownTableBlock;
  assert.equal(table.type, 'table');
  assert.deepEqual(table.align, ['left', 'right']);
  assert.equal(table.rows.length, 1);
  assert.equal(blocks[1]!.type, 'blockquote');
  assert.equal(blocks[2]!.type, 'hr');
  const inline = parseInlineMarkdown('[安全](https://example.com) [危险](javascript:alert(1))');
  const links = inline.filter((node) => node.type === 'link');
  assert.equal(links.length, 1);
  assert.equal(links[0]!.type, 'link');
  if (links[0]!.type === 'link') assert.equal(links[0]!.href, 'https://example.com');
  assert.equal(JSON.stringify(inline).includes('javascript:'), false);
});

test('Markdown 行内解析：自动链接与下划线标识符不被误判为斜体', () => {
  const nodes = parseInlineMarkdown('访问 https://api.deepseek.com/v1 并保留 snake_case_name');
  const link = nodes.find((node) => node.type === 'link');
  assert.ok(link && link.type === 'link');
  assert.equal(link.href, 'https://api.deepseek.com/v1');
  const text = JSON.stringify(nodes);
  assert.match(text, /snake_case_name/);
});
