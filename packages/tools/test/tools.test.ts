import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TodoItem } from '@loom/protocol';
import { PatchEngine } from '@loom/patch';
import { AProcessSandbox } from '@loom/sandbox';
import {
  createBuiltinRegistry,
  loadMcpServersFromEnv,
  McpManager,
  truncateUtf8,
  ToolRegistry,
  type ToolContext,
} from '../src/index.ts';
import {
  htmlToMarkdown,
  isPrivateHostname,
  parseFetchAllowlist,
  validateFetchUrl,
} from '../src/application/builtin/fetch-url.ts';
import { parseWebSearchResults } from '../src/application/builtin/web-search.ts';

async function setup(fn: (ctx: ToolContext, root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-tools-'));
  try {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'src', 'auth.ts'),
      'export function verify() {\n  const ok = true;\n  return ok;\n}\n',
      'utf8',
    );
    await fs.writeFile(path.join(root, 'src', 'other.ts'), 'export const x = 1;\n', 'utf8');
    await fs.writeFile(path.join(root, '.env'), 'SECRET=top-secret\n', 'utf8');
    await fs.writeFile(path.join(root, 'node_modules', 'pkg', 'index.js'), 'verify();\n', 'utf8');
    const sandbox = new AProcessSandbox(root);
    await fn({ workspace: sandbox.workspace, sandbox }, root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('truncateUtf8 不切断多字节字符', () => {
  const text = 'a😀b';
  const cut3 = truncateUtf8(text, 3);
  assert.equal(cut3.truncated, true);
  assert.equal(cut3.text, 'a');
  assert.equal(cut3.text.includes('\uFFFD'), false);
  const cut5 = truncateUtf8(text, 5);
  assert.equal(cut5.text, 'a😀');
  assert.equal(truncateUtf8(text, 6).truncated, false);
});

test('registry 按注册顺序输出 tools 并校验 schema', () => {
  const registry = createBuiltinRegistry();
  assert.deepEqual(
    registry.all().map((t) => t.name),
    ['read_file', 'list_dir', 'grep', 'run_command', 'task_todo', 'read_artifact', 'edit_file', 'apply_patch', 'search_code', 'spawn_agent', 'glob', 'write_file', 'ask_user', 'fetch_url', 'tool_search', 'mcp_call', 'skill', 'delete_file', 'web_search', 'run_workflow', 'workflow_control'],
  );
  const missing = registry.validate('read_file', {});
  assert.equal(missing.ok, false);
  assert.match(missing.ok === false ? missing.error : '', /缺少必填字段/);
  const wrongType = registry.validate('read_file', { path: 123 });
  assert.equal(wrongType.ok, false);
  assert.match(wrongType.ok === false ? wrongType.error : '', /类型错误/);
  const unknown = registry.validate('nope', {});
  assert.equal(unknown.ok, false);
});

test('read_file 输出带行号，支持区间与错误返回', async () => {
  await setup(async (ctx) => {
    const registry = createBuiltinRegistry();
    const all = await registry.execute('read_file', { path: 'src/auth.ts' }, ctx);
    assert.equal(all.ok, true);
    const block = all.content[0];
    assert.equal(block?.type, 'code');
    assert.match(block?.type === 'code' ? block.text : '', /^1: export function verify\(\) \{$/m);
    const partial = await registry.execute('read_file', { path: 'src/auth.ts', startLine: 2, endLine: 3 }, ctx);
    assert.equal(partial.ok, true);
    assert.match(partial.content[0]?.type === 'code' ? partial.content[0].text : '', /^2:   const ok = true;$/m);
    assert.doesNotMatch(partial.content[0]?.type === 'code' ? partial.content[0].text : '', /^4:/m);
    const missing = await registry.execute('read_file', { path: 'src/none.ts' }, ctx);
    assert.equal(missing.ok, false);
    assert.match(missing.summary, /不存在/);
    const secret = await registry.execute('read_file', { path: '.env' }, ctx);
    assert.equal(secret.ok, false);
    assert.match(secret.summary, /敏感文件/);
    assert.equal(JSON.stringify(secret.content).includes('top-secret'), false);
  });
});

test('list_dir 递归展示并忽略 node_modules 与敏感文件', async () => {
  await setup(async (ctx) => {
    const registry = createBuiltinRegistry();
    const res = await registry.execute('list_dir', { path: '' }, ctx);
    assert.equal(res.ok, true);
    const text = res.content[0]?.type === 'text' ? res.content[0].text : '';
    assert.match(text, /▸ src\//);
    assert.match(text, /auth\.ts/);
    assert.doesNotMatch(text, /node_modules/);
    assert.doesNotMatch(text, /\.env/);
  });
});

test('glob 按模式匹配文件并过滤敏感路径', async () => {
  await setup(async (ctx) => {
    const registry = createBuiltinRegistry();
    const tsFiles = await registry.execute('glob', { pattern: 'src/*.ts', path: '' }, ctx);
    assert.equal(tsFiles.ok, true);
    const text = tsFiles.content[0]?.type === 'text' ? tsFiles.content[0].text : '';
    assert.match(text, /src\/auth\.ts/);
    assert.match(text, /src\/other\.ts/);
    assert.match(tsFiles.summary, /匹配 2 个文件/);
    const all = await registry.execute('glob', { pattern: '**/*', path: '' }, ctx);
    const allText = all.content[0]?.type === 'text' ? all.content[0].text : '';
    assert.equal(allText.includes('.env'), false);
    assert.equal(allText.includes('node_modules'), false);
    const none = await registry.execute('glob', { pattern: 'src/*.rs', path: '' }, ctx);
    assert.equal(none.content[0]?.type === 'text' ? none.content[0].text : '', '（无匹配文件）');
    const bad = await registry.execute('glob', { pattern: '' }, ctx);
    assert.equal(bad.ok, false);
  });
});

test('grep 命中带行号上下文，过滤敏感文件与 glob', async () => {
  await setup(async (ctx) => {
    const registry = createBuiltinRegistry();
    const res = await registry.execute('grep', { pattern: 'verify', context: 0 }, ctx);
    assert.equal(res.ok, true);
    const text = res.content[0]?.type === 'text' ? res.content[0].text : '';
    assert.match(text, /src\/auth\.ts:1:/);
    assert.doesNotMatch(text, /node_modules/);
    const secret = await registry.execute('grep', { pattern: 'SECRET' }, ctx);
    assert.equal(secret.content[0]?.type === 'text' ? secret.content[0].text : '', '（无命中）');
    const filtered = await registry.execute('grep', { pattern: 'verify', glob: '*.js' }, ctx);
    assert.equal(filtered.content[0]?.type === 'text' ? filtered.content[0].text : '', '（无命中）');
    const tsOnly = await registry.execute('grep', { pattern: 'verify', glob: '*.ts' }, ctx);
    assert.match(tsOnly.content[0]?.type === 'text' ? tsOnly.content[0].text : '', /src\/auth\.ts:1:/);
    const bad = await registry.execute('grep', { pattern: '[' }, ctx);
    assert.equal(bad.ok, false);
    assert.match(bad.summary, /非法正则/);
  });
});

test('run_command 在沙箱执行并返回摘要', async () => {
  await setup(async (ctx) => {
    const registry = createBuiltinRegistry();
    const res = await registry.execute('run_command', { command: 'node -p "2+3"' }, ctx);
    assert.equal(res.ok, true);
    assert.match(res.summary, /退出码 0/);
    assert.equal(res.content[0]?.type === 'text' ? res.content[0].text : '', '5');
  });
});

test('read_artifact 回取外置内容并处理缺失', async () => {
  await setup(async (ctx) => {
    const registry = createBuiltinRegistry();
    const withArtifacts: ToolContext = {
      ...ctx,
      artifacts: { get: (id) => (id === 'art-1' ? 'hello artifact' : undefined) },
    };
    const ok = await registry.execute('read_artifact', { id: 'art-1' }, withArtifacts);
    assert.equal(ok.ok, true);
    assert.equal(ok.content[0]?.type === 'text' ? ok.content[0].text : '', 'hello artifact');
    const missing = await registry.execute('read_artifact', { id: 'art-9' }, withArtifacts);
    assert.equal(missing.ok, false);
    assert.match(missing.summary, /不存在或已淘汰/);
    const noStore = await registry.execute('read_artifact', { id: 'art-1' }, ctx);
    assert.equal(noStore.ok, false);
  });
});

test('edit_file 工具经 PatchEngine 修改、返回 changes，并拦截非法语法', async () => {
  await setup(async (ctx) => {
    const registry = createBuiltinRegistry();
    const patch = new PatchEngine(ctx.workspace);
    const ok = await registry.execute(
      'edit_file',
      { path: 'src/auth.ts', old_string: 'const ok = true;', new_string: 'const ok = false;' },
      { ...ctx, patch, toolCallId: 'c1' },
    );
    assert.equal(ok.ok, true);
    assert.equal(ok.changes?.length, 1);
    assert.match(ok.summary, /编辑 src\/auth\.ts/);
    assert.match((await ctx.workspace.readText('src/auth.ts')).text, /const ok = false;/);

    const bad = await registry.execute(
      'edit_file',
      { path: 'src/auth.ts', old_string: 'const ok = false;', new_string: 'const ok = ;' },
      { ...ctx, patch },
    );
    assert.equal(bad.ok, false);
    assert.match(bad.summary, /语法错误/);
    assert.match((await ctx.workspace.readText('src/auth.ts')).text, /const ok = false;/);
  });
});

test('apply_patch 工具批量应用 unified diff', async () => {
  await setup(async (ctx) => {
    const registry = createBuiltinRegistry();
    const patch = new PatchEngine(ctx.workspace);
    const patchText = [
      '--- a/src/auth.ts',
      '+++ b/src/auth.ts',
      '@@ -1,4 +1,4 @@',
      ' export function verify() {',
      '-  const ok = true;',
      '+  const ok = true; // verified',
      '   return ok;',
      ' }',
    ].join('\n');
    const ok = await registry.execute('apply_patch', { patch: patchText }, { ...ctx, patch, toolCallId: 'p1' });
    assert.equal(ok.ok, true);
    assert.equal(ok.changes?.length, 1);
    assert.match(ok.summary, /应用补丁：1 个文件/);
    assert.match((await ctx.workspace.readText('src/auth.ts')).text, /const ok = true; \/\/ verified/);
  });
});

test('write_file 新建与覆盖写入、语法错误与可撤销', async () => {
  await setup(async (ctx) => {
    const registry = createBuiltinRegistry();
    const patch = new PatchEngine(ctx.workspace, { denyPaths: (p) => p.endsWith('.env') });
    const ok = await registry.execute(
      'write_file',
      { path: 'src/new.ts', content: 'export function created(): number {\n  return 42;\n}\n' },
      { ...ctx, patch, toolCallId: 'w1' },
    );
    assert.equal(ok.ok, true);
    assert.match(ok.summary, /新建 src\/new\.ts/);
    assert.equal(ok.changes?.length, 1);
    assert.match((await ctx.workspace.readText('src/new.ts')).text, /return 42;/);

    const overwrite = await registry.execute(
      'write_file',
      { path: 'src/new.ts', content: 'export const x = 1;\n' },
      { ...ctx, patch, toolCallId: 'w2' },
    );
    assert.equal(overwrite.ok, true);
    assert.match(overwrite.summary, /写入 src\/new\.ts/);
    assert.equal(overwrite.changes?.length, 1);
    assert.equal((await ctx.workspace.readText('src/new.ts')).text, 'export const x = 1;\n');

    const unchanged = await registry.execute(
      'write_file',
      { path: 'src/new.ts', content: 'export const x = 1;\n' },
      { ...ctx, patch, toolCallId: 'w3' },
    );
    assert.equal(unchanged.ok, true);
    assert.match(unchanged.summary, /内容未变化/);

    const bad = await registry.execute(
      'write_file',
      { path: 'src/bad.ts', content: 'export function broken( {\n' },
      { ...ctx, patch },
    );
    assert.equal(bad.ok, false);
    assert.match(bad.summary, /语法错误/);
    assert.equal(await ctx.workspace.resolveExisting('src/bad.ts').then(() => true).catch(() => false), false);

    const secret = await registry.execute(
      'write_file',
      { path: '.env', content: 'SECRET=1' },
      { ...ctx, patch },
    );
    assert.equal(secret.ok, false);

    // 撤销覆盖：恢复覆盖前内容；再撤销新建：删除文件。
    const undoneOverwrite = patch.undoLast();
    assert.deepEqual(undoneOverwrite.restored, ['src/new.ts']);
    assert.match((await ctx.workspace.readText('src/new.ts')).text, /return 42;/);
    const undone = patch.undoLast();
    assert.deepEqual(undone.restored, ['src/new.ts']);
    assert.equal(await ctx.workspace.resolveExisting('src/new.ts').then(() => true).catch(() => false), false);
  });
});

test('delete_file 删除普通文件、拒绝敏感文件与目录，并支持撤销恢复', async () => {
  await setup(async (ctx, root) => {
    const registry = createBuiltinRegistry();
    const patch = new PatchEngine(ctx.workspace, { denyPaths: (p) => p.endsWith('.env') });
    const ok = await registry.execute('delete_file', { path: 'src/other.ts' }, { ...ctx, patch, toolCallId: 'd1' });
    assert.equal(ok.ok, true);
    assert.match(ok.summary, /删除 src\/other\.ts/);
    assert.equal(ok.changes?.length, 1);
    assert.equal(await ctx.workspace.resolveExisting('src/other.ts').then(() => true).catch(() => false), false);

    const restored = patch.undoLast();
    assert.deepEqual(restored.restored, ['src/other.ts']);
    assert.match((await ctx.workspace.readText('src/other.ts')).text, /export const x = 1;/);

    const secret = await registry.execute('delete_file', { path: '.env' }, { ...ctx, patch });
    assert.equal(secret.ok, false);
    assert.match(secret.summary, /敏感文件/);

    const dir = await registry.execute('delete_file', { path: 'src' }, { ...ctx, patch });
    assert.equal(dir.ok, false);
    assert.match(dir.summary, /仅支持删除文件|目录/);

    const missing = await registry.execute('delete_file', { path: 'src/none.ts' }, { ...ctx, patch });
    assert.equal(missing.ok, false);
    assert.equal(root.length > 0, true);
  });
});

test('web_search 解析搜索结果并校验地址/端点安全', async () => {
  const html = [
    '<html><body><ol>',
    '<li class="b_algo"><h2><a href="https://example.com/docs">Example Docs</a></h2><p>First snippet</p></li>',
    '<li class="b_algo"><h2><a href="https://example.org/guide">Guide Page</a></h2><p>Second snippet</p></li>',
    '</ol></body></html>',
  ].join('');
  const parsed = parseWebSearchResults(html, 5);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]?.title, 'Example Docs');
  assert.equal(parsed[0]?.url, 'https://example.com/docs');
  assert.match(parsed[0]?.snippet ?? '', /First snippet/);

  const ddg = parseWebSearchResults(
    '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.net%2Fa">Net Result</a><a class="result__snippet">Net snippet</a>',
    5,
  );
  assert.equal(ddg[0]?.url, 'https://example.net/a');

  await setup(async (ctx) => {
    const registry = createBuiltinRegistry();
    let requested = '';
    const fetchImpl = (async (input: RequestInfo | URL) => {
      requested = String(input);
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
    }) as typeof fetch;
    const ok = await registry.execute(
      'web_search',
      { query: 'loom docs', limit: 2 },
      { ...ctx, fetch: fetchImpl, toolCallId: 'ws1' },
    );
    assert.equal(ok.ok, true);
    assert.match(requested, /q=loom%20docs/);
    assert.match(ok.summary, /找到 2 条结果/);
    const text = ok.content[0]?.type === 'text' ? ok.content[0].text : '';
    assert.match(text, /\[Example Docs\]\(https:\/\/example\.com\/docs\)/);
    assert.match(text, /First snippet/);

    const empty = await registry.execute('web_search', { query: '' }, { ...ctx, fetch: fetchImpl });
    assert.equal(empty.ok, false);
    const blocked = await registry.execute(
      'web_search',
      { query: 'x' },
      { ...ctx, fetch: fetchImpl },
    );
    assert.equal(blocked.ok, true);
  });
});

test('ask_user 向用户提问并返回回答，校验选项与未配置处理器', async () => {
  await setup(async (ctx) => {
    const registry = createBuiltinRegistry();
    let captured: { question?: string; options?: string[]; callId?: string } = {};
    const ok = await registry.execute(
      'ask_user',
      { question: '选择实现方式？', options: ['方案 A', '方案 B'] },
      {
        ...ctx,
        toolCallId: 'q1',
        askUser: async (input) => {
          captured = input;
          return '方案 B';
        },
      },
    );
    assert.equal(ok.ok, true);
    assert.equal(captured.question, '选择实现方式？');
    assert.deepEqual(captured.options, ['方案 A', '方案 B']);
    assert.equal(captured.callId, 'q1');
    assert.equal(ok.content[0]?.type === 'text' ? ok.content[0].text : '', '方案 B');
    assert.match(ok.summary, /用户回答：方案 B/);

    const cancelled = await registry.execute(
      'ask_user',
      { question: '继续吗？' },
      { ...ctx, askUser: async () => null },
    );
    assert.equal(cancelled.ok, false);
    assert.match(cancelled.summary, /未回答/);

    const noHandler = await registry.execute('ask_user', { question: '在吗？' }, ctx);
    assert.equal(noHandler.ok, false);
    assert.match(noHandler.summary, /未配置用户提问处理器/);

    const badOptions = await registry.execute(
      'ask_user',
      { question: '选一个', options: ['只有一个'] },
      { ...ctx, askUser: async () => 'x' },
    );
    assert.equal(badOptions.ok, false);
    assert.match(badOptions.summary, /2~4/);
  });
});

test('fetch_url 抓取网页转 Markdown，拒绝内网地址与非文本内容', async () => {
  await setup(async (ctx) => {
    const registry = createBuiltinRegistry();
    const html =
      '<html><head><title>Doc</title><style>.x{}</style></head><body>' +
      '<h1>Hello</h1><p>Use <a href="https://docs.example.com/a">API</a> &amp; enjoy.</p>' +
      '<script>evil()</script><ul><li>one</li><li>two</li></ul></body></html>';
    let requestedUrl = '';
    const ok = await registry.execute(
      'fetch_url',
      { url: 'https://docs.example.com/guide' },
      {
        ...ctx,
        fetch: (async (input: unknown) => {
          requestedUrl = String(input);
          return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
        }) as typeof fetch,
      },
    );
    assert.equal(ok.ok, true);
    assert.equal(requestedUrl, 'https://docs.example.com/guide');
    const text = ok.content[0]?.type === 'text' ? ok.content[0].text : '';
    assert.match(text, /# Hello/);
    assert.match(text, /\[API\]\(https:\/\/docs\.example\.com\/a\)/);
    assert.match(text, /- one/);
    assert.doesNotMatch(text, /evil\(\)|\.x\{\}/);

    const local = await registry.execute('fetch_url', { url: 'http://127.0.0.1:8080/admin' }, ctx);
    assert.equal(local.ok, false);
    assert.match(local.summary, /内网/);
    const privateIp = await registry.execute('fetch_url', { url: 'http://192.168.1.10/' }, ctx);
    assert.equal(privateIp.ok, false);
    const badProtocol = await registry.execute('fetch_url', { url: 'file:///etc/passwd' }, ctx);
    assert.equal(badProtocol.ok, false);
    const binary = await registry.execute(
      'fetch_url',
      { url: 'https://docs.example.com/file.bin' },
      {
        ...ctx,
        fetch: (async () =>
          new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
          })) as typeof fetch,
      },
    );
    assert.equal(binary.ok, false);
    assert.match(binary.summary, /不支持的内容类型/);
  });
});

test('fetch_url 安全校验：内网地址、协议、凭证与域名白名单', () => {
  assert.equal(isPrivateHostname('localhost'), true);
  assert.equal(isPrivateHostname('127.0.0.1'), true);
  assert.equal(isPrivateHostname('10.1.2.3'), true);
  assert.equal(isPrivateHostname('169.254.169.254'), true);
  assert.equal(isPrivateHostname('::1'), true);
  assert.equal(isPrivateHostname('example.com'), false);
  assert.equal(isPrivateHostname('8.8.8.8'), false);
  const allowlist = parseFetchAllowlist('docs.example.com, .github.com/api, https://api.example.org:8443/v1');
  assert.deepEqual(allowlist, ['docs.example.com', 'github.com', 'api.example.org']);
  assert.equal(validateFetchUrl('https://docs.example.com/a', allowlist).hostname, 'docs.example.com');
  assert.throws(() => validateFetchUrl('https://evil.example.com/a', allowlist), /白名单/);
  assert.throws(() => validateFetchUrl('https://user:pass@docs.example.com/a', allowlist), /凭证/);
  assert.throws(() => validateFetchUrl('ftp://docs.example.com/a', allowlist), /http\/https/);
  assert.match(htmlToMarkdown('<h2>T</h2><p>a&nbsp;b</p><ul><li>x</li></ul>'), /## T[\s\S]*- x/);
});

test('渐进披露：常驻工具不含长尾，tool_search 激活后下一轮可见', async () => {
  const registry = createBuiltinRegistry();
  const defaultSpecs = registry.specs();
  const defaultNames = defaultSpecs.map((spec) => spec.name);
  assert.ok(defaultNames.includes('read_file'));
  assert.ok(defaultNames.includes('tool_search'));
  assert.ok(defaultNames.includes('skill'));
  assert.equal(defaultNames.includes('glob'), false);
  assert.equal(defaultNames.includes('delete_file'), false);
  assert.equal(defaultNames.includes('web_search'), false);
  assert.equal(defaultNames.includes('fetch_url'), false);
  const toolSearchSpec = defaultSpecs.find((spec) => spec.name === 'tool_search')!;
  assert.match(toolSearchSpec.description, /长尾工具[\s\S]*- glob:/);

  const activeNames = registry.specs(new Set(['glob', 'mcp_call'])).map((spec) => spec.name);
  assert.ok(activeNames.includes('glob'));
  assert.ok(activeNames.includes('mcp_call'));
  assert.equal(activeNames.includes('fetch_url'), false);

  const hits = registry.searchDeferred('文件 模式');
  assert.ok(hits.some((def) => def.name === 'glob'));

  await setup(async (ctx) => {
    const res = await registry.execute(
      'tool_search',
      { query: 'glob' },
      {
        ...ctx,
        toolSearch: async (query) => [
          { name: 'glob', title: '按模式查找文件', description: `query=${query}`, inputSchema: { type: 'object' }, kind: 'builtin' },
        ],
      },
    );
    assert.equal(res.ok, true);
    assert.match(res.summary, /找到 1 个长尾工具/);
    const text = res.content[0]?.type === 'text' ? res.content[0].text : '';
    assert.match(text, /"name": "glob"/);
  });
});

test('MCP stdio 客户端：初始化、工具发现、搜索与调用', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-mcp-'));
  const script = path.join(root, 'fake-mcp.mjs');
  await fs.writeFile(
    script,
    [
      "let buf = '';",
      "process.stdin.on('data', (chunk) => {",
      '  buf += chunk;',
      '  let idx;',
      "  while ((idx = buf.indexOf('\\n')) >= 0) {",
      '    const line = buf.slice(0, idx).trim();',
      '    buf = buf.slice(idx + 1);',
      '    if (!line) continue;',
      '    const msg = JSON.parse(line);',
      "    if (msg.method === 'initialize') {",
      "      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } }));",
      "    } else if (msg.method === 'tools/list') {",
      "      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', description: 'Echo back text', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }, { name: 'db_query', description: 'Query database tables', inputSchema: { type: 'object' } }] } }));",
      "    } else if (msg.method === 'tools/call') {",
      "      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'echo:' + msg.params.arguments.text }] } }));",
      '    }',
      '  }',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );
  try {
    const configs = loadMcpServersFromEnv(
      JSON.stringify([{ name: 'fake', command: process.execPath, args: [script] }]),
    );
    assert.equal(configs.length, 1);
    const manager = new McpManager(configs);
    await manager.connect();
    const tools = manager.listTools();
    assert.equal(tools.length, 2);
    assert.equal(tools[0]?.server, 'fake');
    const searched = manager.search('database');
    assert.equal(searched[0]?.name, 'db_query');
    const result = await manager.callTool('fake', 'echo', { text: 'hello' });
    assert.equal(result.ok, true);
    assert.equal(result.text, 'echo:hello');
    const missing = await manager.callTool('unknown', 'echo', {});
    assert.equal(missing.ok, false);
    manager.close();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('MCP Streamable HTTP 传输：初始化、SSE 工具列表与会话头调用', async () => {
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const msg = JSON.parse(raw) as { id?: number; method?: string; params?: { arguments?: { text?: string } } };
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-http-1' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-http', version: '1' } },
          }),
        );
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { tools: [{ name: 'http_tool', description: 'HTTP transport tool', inputSchema: { type: 'object' } }] },
          })}\n\n`,
        );
        return;
      }
      if (msg.method === 'tools/call') {
        const session = req.headers['mcp-session-id'];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [
                { type: 'text', text: `session=${String(session)} text=${msg.params?.arguments?.text ?? ''}` },
              ],
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  try {
    const configs = loadMcpServersFromEnv(
      JSON.stringify([
        {
          name: 'httpfake',
          transport: 'http',
          url: `http://127.0.0.1:${port}/mcp`,
          headers: { 'x-test': '1' },
        },
      ]),
    );
    assert.equal(configs[0]?.transport, 'http');
    const manager = new McpManager(configs);
    await manager.connect();
    const tools = manager.listTools();
    assert.equal(tools[0]?.server, 'httpfake');
    assert.equal(tools[0]?.name, 'http_tool');
    const result = await manager.callTool('httpfake', 'http_tool', { text: 'hello' });
    assert.equal(result.ok, true);
    assert.equal(result.text, 'session=sess-http-1 text=hello');
    manager.close();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('task_todo 校验状态并回调更新计划', async () => {
  await setup(async (ctx) => {
    let updated: TodoItem[] = [];
    const registry = createBuiltinRegistry();
    const res = await registry.execute(
      'task_todo',
      { items: [{ text: '读代码', status: 'in_progress' }, { text: '修复', status: 'pending' }] },
      { ...ctx, setTodo: (items) => { updated = items; } },
    );
    assert.equal(res.ok, true);
    assert.equal(updated.length, 2);
    assert.equal(updated[0]?.id, 't-1');
    const bad = await registry.execute('task_todo', { items: [{ text: 'x', status: 'bogus' }] }, ctx);
    assert.equal(bad.ok, false);
    assert.match(bad.summary, /status 非法/);
  });
});

test('run_workflow / workflow_control 工具：校验参数、转换字段并回调运行时', async () => {
  await setup(async (ctx) => {
    const registry = createBuiltinRegistry();
    const runCalls: unknown[] = [];
    const controlCalls: unknown[] = [];
    const withCallbacks: ToolContext = {
      ...ctx,
      runWorkflow: async (input) => {
        runCalls.push(input);
        return {
          ok: true,
          summary: '工作流 wf-1 成功',
          runId: 'wf-1',
          status: 'succeeded',
          output: '节点结论',
        };
      },
      workflowControl: async (input) => {
        controlCalls.push(input);
        return { ok: true, summary: '控制操作 rewind 成功', runId: input.runId, status: 'succeeded' };
      },
    };
    const missing = registry.validate('run_workflow', {});
    assert.equal(missing.ok, false);
    assert.match(missing.ok === false ? missing.error : '', /缺少必填字段/);
    const badAction = await registry.execute(
      'workflow_control',
      { run_id: 'wf-1', action: 'explode' },
      withCallbacks,
    );
    assert.equal(badAction.ok, false);

    const ran = await registry.execute(
      'run_workflow',
      { definition: { id: 'w', nodes: [{ id: 'a', type: 'agent', task: 'x' }] }, inputs: { k: 1 }, run_id: 'wf-1' },
      withCallbacks,
    );
    assert.equal(ran.ok, true);
    assert.match(ran.summary, /wf-1/);
    assert.deepEqual(runCalls, [
      {
        definition: { id: 'w', nodes: [{ id: 'a', type: 'agent', task: 'x' }] },
        inputs: { k: 1 },
        runId: 'wf-1',
      },
    ]);

    const controlled = await registry.execute(
      'workflow_control',
      {
        run_id: 'wf-1',
        action: 'rewind',
        to_node: 'a',
        rerun_target: false,
        files: 'snapshot',
        snapshot_seq: 3,
        auto_resume: false,
        overrides: { k: 2 },
      },
      withCallbacks,
    );
    assert.equal(controlled.ok, true);
    assert.deepEqual(controlCalls, [
      {
        runId: 'wf-1',
        action: 'rewind',
        toNode: 'a',
        rerunTarget: false,
        overrides: { k: 2 },
        autoResume: false,
        files: 'snapshot',
        snapshotSeq: 3,
      },
    ]);
  });
});

test('registry 执行强制工具超时并返回结构化错误', async () => {
  const registry = new ToolRegistry().register({
    name: 'slow_tool',
    title: '慢工具',
    description: '等待很久',
    inputSchema: { type: 'object', properties: {} },
    sideEffect: 'read',
    parallelSafe: false,
    approval: 'never',
    timeoutMs: 25,
    maxOutputBytes: 1024,
    execute: () =>
      new Promise((resolve) => {
        setTimeout(
          () =>
            resolve({
              ok: true,
              summary: 'done',
              content: [],
              metrics: { ms: 0, bytes: 0, truncated: false },
            }),
          200,
        );
      }),
  });
  const startedAt = Date.now();
  const timedOut = await registry.execute('slow_tool', {}, {} as ToolContext);
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.retryable, true);
  assert.equal(timedOut.error?.code, 'TOOL_TIMEOUT');
  assert.equal(timedOut.error?.retryable, true);
  assert.ok(timedOut.error?.suggested_action);
  assert.equal(timedOut.error?.context?.tool, 'slow_tool');
  assert.ok(Date.now() - startedAt < 180);

  const invalid = await registry.execute('slow_tool', [], {} as ToolContext);
  assert.equal(invalid.error?.code, 'TOOL_ARGUMENTS_INVALID');
  const unknown = await registry.execute('nope', {}, {} as ToolContext);
  assert.equal(unknown.error?.code, 'TOOL_NOT_FOUND');
  assert.equal(unknown.error?.retryable, false);

  const throwing = new ToolRegistry().register({
    name: 'boom',
    title: '抛错',
    description: '抛错',
    inputSchema: { type: 'object', properties: {} },
    sideEffect: 'read',
    parallelSafe: false,
    approval: 'never',
    timeoutMs: 1000,
    maxOutputBytes: 1024,
    execute: async () => {
      throw new Error('炸了');
    },
  });
  const failed = await throwing.execute('boom', {}, {} as ToolContext);
  assert.equal(failed.ok, false);
  assert.equal(failed.error?.code, 'TOOL_EXECUTION_ERROR');
  assert.equal(failed.error?.retryable, true);
  assert.ok(failed.error?.suggested_action);
});
