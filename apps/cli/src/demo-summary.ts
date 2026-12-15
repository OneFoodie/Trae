#!/usr/bin/env node
import path from 'node:path';
import { ContextEngine } from '@loom/context';
import { OpenAiJsonClient } from '@loom/gateway';
import { AgentRuntime, createStructuredSummarizer } from '@loom/runtime';
import type { StructuredSummarizer } from '@loom/context';
import { DemoProvider } from './demo-provider.ts';
import { loadEnvFile } from './env.ts';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const envFileArg = args.find((arg) => arg.startsWith('--env-file='));
  const repoArg = args.find((arg) => !arg.startsWith('--'));
  loadEnvFile(path.resolve(envFileArg ? envFileArg.slice('--env-file='.length) : '.env'));

  const apiKey = process.env.LOOM_SUMMARY_API_KEY ?? process.env.DEEPSEEK_API_KEY;
  if (!apiKey) {
    console.error('缺少 DEEPSEEK_API_KEY / LOOM_SUMMARY_API_KEY（可写入 .env 测试配置）');
    process.exitCode = 1;
    return;
  }
  const model = process.env.LOOM_SUMMARY_MODEL ?? 'deepseek-flash';
  const baseUrl = process.env.LOOM_SUMMARY_BASE_URL ?? 'https://api.deepseek.com/v1';
  const repoRoot = path.resolve(repoArg ?? 'examples/sample-repo');

  const client = new OpenAiJsonClient({ apiKey, model, baseUrl });
  const baseSummarizer = createStructuredSummarizer(client, {
    onError: (err) => {
      console.error('[摘要] 调用失败，降级为确定性压缩:', err instanceof Error ? err.message : String(err));
    },
  });
  let summaryCount = 0;
  const summarizer: StructuredSummarizer = async (messages, previous) => {
    const result = await baseSummarizer(messages, previous);
    if (result) {
      summaryCount++;
      console.log(`\n[摘要] 第 ${summaryCount} 次压缩 ${messages.length} 条旧消息（model=${model}）`);
      console.log(JSON.stringify(result, null, 2));
    }
    return result;
  };

  // 缩小窗口 + 多轮对话触发摘要压缩，同时保留完整工具观测避免截断误报。
  const context = new ContextEngine({ limitTokens: 900, compactAtRatio: 0.5, summarizer });
  const runtime = new AgentRuntime({
    workspaceRoot: repoRoot,
    provider: new DemoProvider(),
    context,
    sessionId: `demo-summary-${Date.now()}`,
  });

  console.log(`Demo 摘要验证 · repo=${repoRoot} · summaryModel=${model} · contextLimit=${context.limitTokens}`);

  const prompts = [
    '解释 @src/auth.ts 中的 verifyPassword 函数',
    '解释 @src/auth.ts 中的 login 函数',
    '总结前面读到的登录校验逻辑',
  ];
  for (const [index, prompt] of prompts.entries()) {
    const result = await runtime.runTask(prompt);
    console.log(`\n[turn ${index + 1}] outcome=${result.outcome}`);
    if (result.text.length > 0) console.log(result.text);
    if (result.outcome === 'error') process.exitCode = 1;
  }

  if (summaryCount === 0) {
    console.error('\n[验证失败] 多轮对话未触发摘要模型调用');
    process.exitCode = 1;
  } else {
    console.log(`\n[验证通过] 共触发结构化摘要 ${summaryCount} 次`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
