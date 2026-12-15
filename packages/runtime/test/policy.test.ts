import test from 'node:test';
import assert from 'node:assert/strict';
import { isSensitivePath } from '@loom/protocol';
import { evaluateCommand, evaluateToolCall, type PolicyToolShape } from '../src/domain/policy.ts';

const readTool: PolicyToolShape = { name: 'read_file', sideEffect: 'read', approval: 'never' };
const cmdTool: PolicyToolShape = { name: 'run_command', sideEffect: 'exec', approval: 'once' };
const todoTool: PolicyToolShape = { name: 'task_todo', sideEffect: 'write', approval: 'never' };

test('只读白名单命令 allow，破坏性/出网/git 危险命令 ask', () => {
  assert.equal(evaluateCommand('git status --short', { platform: 'linux' }).decision, 'allow');
  assert.equal(evaluateCommand('git diff HEAD~1', { platform: 'linux' }).decision, 'allow');
  assert.equal(evaluateCommand('rm -rf build', { platform: 'linux' }).decision, 'ask');
  assert.equal(evaluateCommand('curl https://example.com', { platform: 'linux' }).decision, 'ask');
  assert.equal(evaluateCommand('git push origin main', { platform: 'linux' }).decision, 'ask');
  assert.equal(evaluateCommand('git status; rm -rf /', { platform: 'linux' }).decision, 'ask');
});

test('Windows 危险命令按 OS 加载且大小写/后缀归一', () => {
  assert.equal(evaluateCommand('DEL /Q build', { platform: 'win32' }).decision, 'ask');
  assert.equal(evaluateCommand('format.exe C:', { platform: 'win32' }).decision, 'ask');
  assert.equal(evaluateCommand('powershell -EncodedCommand abc', { platform: 'win32' }).decision, 'ask');
  assert.equal(evaluateCommand('git status', { platform: 'win32' }).decision, 'allow');
});

test('CI 模式下需审批的动作直接拒绝（fail-closed）', () => {
  const result = evaluateCommand('rm -rf build', { platform: 'linux', mode: 'ci' });
  assert.equal(result.decision, 'ask');
  const ci = evaluateToolCall(cmdTool, { command: 'node -p 1' }, { platform: 'linux', mode: 'ci' });
  assert.equal(ci.decision, 'deny');
  assert.match(ci.reason, /CI 模式/);
});

test('敏感路径 deny、普通读 allow、计划工具 allow、未知工具 deny', () => {
  assert.equal(isSensitivePath('.env'), true);
  assert.equal(isSensitivePath('config/.env.local'), true);
  assert.equal(isSensitivePath('id_rsa'), true);
  assert.equal(isSensitivePath('src/auth.ts'), false);
  assert.equal(evaluateToolCall(readTool, { path: '.env' }).decision, 'deny');
  assert.equal(evaluateToolCall(readTool, { path: 'src/auth.ts' }).decision, 'allow');
  assert.equal(evaluateToolCall(todoTool, { items: [] }).decision, 'allow');
  assert.equal(evaluateToolCall(undefined, {}).decision, 'deny');
});

test('工作区编辑 allow（含敏感路径 deny），未分类写操作走 ask fallback', () => {
  const editTool: PolicyToolShape = { name: 'edit_file', sideEffect: 'write', approval: 'never' };
  assert.equal(evaluateToolCall(editTool, { path: 'src/a.ts' }).decision, 'allow');
  assert.equal(evaluateToolCall(editTool, { path: '.env' }).decision, 'deny');
  const patchTool: PolicyToolShape = { name: 'apply_patch', sideEffect: 'write', approval: 'never' };
  assert.equal(evaluateToolCall(patchTool, { patch: '--- a/src/a.ts\n+++ b/src/a.ts\n' }).decision, 'allow');
  assert.equal(evaluateToolCall(patchTool, { patch: '--- a/.env\n+++ b/.env\n' }).decision, 'deny');
  const writeTool: PolicyToolShape = { name: 'write_file', sideEffect: 'write', approval: 'never' };
  assert.equal(evaluateToolCall(writeTool, { path: 'src/new.ts' }).decision, 'allow');
  assert.equal(evaluateToolCall(writeTool, { path: '.env' }).decision, 'deny');
  const genericWrite: PolicyToolShape = { name: 'custom_write', sideEffect: 'write', approval: 'once' };
  assert.equal(evaluateToolCall(genericWrite, {}).decision, 'ask');
  // 项目记忆写入需要审批（设计 5.6）。
  assert.equal(evaluateToolCall(editTool, { path: '.loom/memory.md' }).decision, 'ask');
  assert.match(evaluateToolCall(editTool, { path: '.loom/memory.md' }).reason, /项目记忆/);
  assert.equal(evaluateToolCall(writeTool, { path: '.loom/memory.md' }).decision, 'ask');
  assert.equal(
    evaluateToolCall(patchTool, { patch: '--- a/.loom/memory.md\n+++ b/.loom/memory.md\n' }).decision,
    'ask',
  );
});

test('ask_user 在 CI 模式拒绝，fetch_url 需要审批且 CI 拒绝', () => {
  const askTool: PolicyToolShape = { name: 'ask_user', sideEffect: 'read', approval: 'never' };
  assert.equal(evaluateToolCall(askTool, { question: '选哪个？' }).decision, 'allow');
  const askCi = evaluateToolCall(askTool, { question: '选哪个？' }, { mode: 'ci' });
  assert.equal(askCi.decision, 'deny');
  assert.match(askCi.reason, /CI 模式/);

  const fetchTool: PolicyToolShape = { name: 'fetch_url', sideEffect: 'network', approval: 'once' };
  const fetchDecision = evaluateToolCall(fetchTool, { url: 'https://example.com' });
  assert.equal(fetchDecision.decision, 'ask');
  assert.match(fetchDecision.reason, /出网/);
  assert.equal(
    evaluateToolCall(fetchTool, { url: 'https://example.com' }, { mode: 'ci' }).decision,
    'deny',
  );
});
