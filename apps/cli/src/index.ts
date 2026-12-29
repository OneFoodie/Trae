#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { OpenAiCompatibleProvider, OpenAiJsonClient } from '@loom/gateway';
import { selectPromptVersion } from '@loom/context';
import { OpenAiEmbeddingProvider } from '@loom/indexer';
import {
  AgentRuntime,
  createSearchStack,
  createStructuredSummarizer,
  defaultGlobalSkillRoots,
  type ApprovalHandler,
  type AskUserHandler,
} from '@loom/runtime';
import type { StructuredSummarizer } from '@loom/context';
import type { ModelProvider } from '@loom/protocol';
import type { CloudHypervisorConfig } from '@loom/sandbox';
import { DemoProvider } from './demo-provider.ts';
import { loadEnvFile } from './env.ts';
import {
  formatWorkflowResult,
  parseWorkflowControlInput,
  parseWorkflowInputs,
  readWorkflowDefinitionFile,
} from './workflow-cli.ts';

function renderHunks(hunks: Array<{ lines: Array<{ kind: 'context' | 'add' | 'del'; text: string }> }>): string {
  return hunks
    .flatMap((hunk) =>
      hunk.lines.map(
        (line) => `${line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '} ${line.text}`,
      ),
    )
    .slice(0, 200)
    .join('\n');
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: {
      repo: { type: 'string', default: process.cwd() },
      provider: { type: 'string', default: process.env.LOOM_PROVIDER ?? 'mock' },
      prompt: { type: 'string' },
      model: { type: 'string', default: process.env.LOOM_MODEL_NAME ?? 'gpt-4o-mini' },
      'base-url': { type: 'string', default: process.env.LOOM_MODEL_BASE_URL ?? 'https://api.openai.com/v1' },
      'session-log': { type: 'string' },
      'no-session-log': { type: 'boolean', default: false },
      'session-id': { type: 'string' },
      resume: { type: 'boolean', default: false },
      'sandbox-tier': { type: 'string', default: process.env.LOOM_SANDBOX_TIER ?? 'A' },
      'ch-kernel': { type: 'string' },
      'ch-rootfs': { type: 'string' },
      'ch-initramfs': { type: 'string' },
      'ch-binary': { type: 'string' },
      'ch-virtiofsd': { type: 'string' },
      'ch-virtiofs-socket': { type: 'string' },
      'ch-workspace-tag': { type: 'string' },
      'ch-workspace-path': { type: 'string' },
      'ch-cpus': { type: 'string' },
      'ch-memory-mb': { type: 'string' },
      'ch-no-virtiofs': { type: 'boolean', default: false },
      'no-summary': { type: 'boolean', default: false },
      'env-file': { type: 'string', default: '.env' },
      'remote-vm': { type: 'string' },
      'no-rerank': { type: 'boolean', default: false },
      'audit-log': { type: 'string' },
      'no-audit': { type: 'boolean', default: false },
      'max-tokens': { type: 'string' },
      'max-tool-calls': { type: 'string' },
      'max-duration-ms': { type: 'string' },
      /** 工作流模式：直接运行定义 JSON 文件（不进入对话）。 */
      workflow: { type: 'string' },
      'workflow-input': { type: 'string' },
      'workflow-run-id': { type: 'string' },
      /** 工作流控制模式：直接对已有 runId 执行控制动作（JSON）。 */
      'workflow-control': { type: 'string' },
    },
    allowPositionals: true,
  });

  loadEnvFile(path.resolve(values['env-file'] ?? '.env'));

  const repoRoot = path.resolve(values.repo ?? process.cwd());
  const sandboxTier = (values['sandbox-tier'] ?? 'A').toUpperCase();
  if (sandboxTier !== 'A' && sandboxTier !== 'B' && sandboxTier !== 'C') {
    console.error(`未知沙箱档位: ${values['sandbox-tier']}（可选 A / B / C）`);
    process.exitCode = 1;
    return;
  }
  const chKernel = values['ch-kernel'] ?? process.env.LOOM_CH_KERNEL;
  const chRootfs = values['ch-rootfs'] ?? process.env.LOOM_CH_ROOTFS;
  const chInitramfs = values['ch-initramfs'] ?? process.env.LOOM_CH_INITRAMFS;
  const chBinary = values['ch-binary'] ?? process.env.LOOM_CLOUD_HYPERVISOR;
  const chVirtiofsd = values['ch-virtiofsd'] ?? process.env.LOOM_CH_VIRTIOFSD;
  const chVirtiofsSocket = values['ch-virtiofs-socket'] ?? process.env.LOOM_CH_VIRTIOFS_SOCKET;
  const chWorkspaceTag = values['ch-workspace-tag'] ?? process.env.LOOM_CH_WORKSPACE_TAG;
  const chWorkspacePath = values['ch-workspace-path'] ?? process.env.LOOM_CH_WORKSPACE_PATH;
  const chNoVirtiofs = values['ch-no-virtiofs'] === true || process.env.LOOM_CH_NO_VIRTIOFS === '1';
  const chCpusRaw = values['ch-cpus'] !== undefined ? Number(values['ch-cpus']) : undefined;
  const chMemoryRaw = values['ch-memory-mb'] !== undefined ? Number(values['ch-memory-mb']) : undefined;
  const cloudHypervisor: CloudHypervisorConfig | undefined =
    sandboxTier === 'C' && chKernel && (chRootfs || chInitramfs)
      ? {
          kernelPath: chKernel,
          ...(chRootfs ? { rootfsPath: chRootfs } : {}),
          ...(chInitramfs ? { initramfsPath: chInitramfs } : {}),
          ...(chBinary ? { binary: chBinary } : {}),
          ...(chCpusRaw !== undefined && Number.isInteger(chCpusRaw) && chCpusRaw > 0
            ? { cpus: chCpusRaw }
            : {}),
          ...(chMemoryRaw !== undefined && Number.isInteger(chMemoryRaw) && chMemoryRaw >= 128
            ? { memoryMiB: chMemoryRaw }
            : {}),
          workspaceShare: chNoVirtiofs
            ? false
            : {
                ...(chVirtiofsd ? { virtiofsdPath: chVirtiofsd } : {}),
                ...(chVirtiofsSocket ? { socketPath: chVirtiofsSocket } : {}),
                ...(chWorkspaceTag ? { tag: chWorkspaceTag } : {}),
                ...(chWorkspacePath ? { guestPath: chWorkspacePath } : {}),
              },
        }
      : undefined;
  let provider: ModelProvider;
  if (values.provider === 'mock') {
    provider = new DemoProvider();
  } else if (values.provider === 'openai') {
    const apiKey = process.env.LOOM_MODEL_API_KEY;
    if (!apiKey) {
      console.error('缺少环境变量 LOOM_MODEL_API_KEY（--provider openai 时需要）');
      process.exitCode = 1;
      return;
    }
    provider = new OpenAiCompatibleProvider({
      baseUrl: values['base-url'],
      apiKey,
      model: values.model ?? 'gpt-4o-mini',
    });
  } else {
    console.error(`未知 provider: ${values.provider}`);
    process.exitCode = 1;
    return;
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const approval: ApprovalHandler = async (req) => {
    if (!process.stdin.isTTY) return false;
    const rendered = JSON.stringify(req.input).slice(0, 300);
    const answer = await rl.question(
      `\n[审批] 允许执行 ${req.tool}: ${rendered}\n理由: ${req.reason}\n` +
        '[y]允许 / [n]拒绝 / [a]本会话始终允许 / [d]本会话始终拒绝: ',
    );
    const choice = answer.trim().toLowerCase();
    if (choice === 'a' || choice === 'always') return { approved: true, remember: true };
    if (choice === 'd' || choice === 'deny-always') return { approved: false, remember: true };
    return { approved: /^y(es)?$/i.test(choice) };
  };
  const askUser: AskUserHandler = async (req) => {
    if (!process.stdin.isTTY) return null;
    const optionLines =
      req.options.length > 0
        ? `\n选项:\n${req.options.map((option, index) => `  ${index + 1}. ${option}`).join('\n')}`
        : '';
    const answer = await rl.question(`\n[提问] ${req.question}${optionLines}\n回答: `);
    const trimmed = answer.trim();
    if (trimmed.length === 0) return null;
    if (req.options.length > 0 && /^\d+$/.test(trimmed)) {
      const index = Number.parseInt(trimmed, 10);
      if (index >= 1 && index <= req.options.length) return req.options[index - 1]!;
    }
    return trimmed;
  };

  const sessionId = values['session-id'] ?? `cli-${Date.now()}`;
  const sessionDir = process.env.LOOM_SESSION_DIR ?? path.join(os.homedir(), '.loom', 'sessions');
  const eventLogPath = values['no-session-log']
    ? undefined
    : path.resolve(values['session-log'] ?? path.join(sessionDir, `${sessionId}.jsonl`));
  const checkpointDir =
    process.env.LOOM_CHECKPOINT_DIR ?? path.join(os.homedir(), '.loom', 'checkpoints');
  const auditDir = process.env.LOOM_AUDIT_DIR ?? path.join(os.homedir(), '.loom', 'audit');
  const auditLogPath = values['no-audit']
    ? undefined
    : path.resolve(values['audit-log'] ?? path.join(auditDir, `${sessionId}.jsonl`));

  const parseOptionalInt = (raw: string | undefined, name: string): number | undefined => {
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0) throw new Error(`${name} 必须是非负整数`);
    return value;
  };
  let quota:
    | { maxTokens?: number; maxToolCalls?: number; maxDurationMs?: number }
    | undefined;
  try {
    const maxTokens = parseOptionalInt(values['max-tokens'], '--max-tokens');
    const maxToolCalls = parseOptionalInt(values['max-tool-calls'], '--max-tool-calls');
    const maxDurationMs = parseOptionalInt(values['max-duration-ms'], '--max-duration-ms');
    if (maxTokens !== undefined || maxToolCalls !== undefined || maxDurationMs !== undefined) {
      quota = {
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(maxToolCalls !== undefined ? { maxToolCalls } : {}),
        ...(maxDurationMs !== undefined ? { maxDurationMs } : {}),
      };
    }
  } catch (err) {
    rl.close();
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
    return;
  }

  const summaryApiKey = process.env.LOOM_SUMMARY_API_KEY ?? process.env.DEEPSEEK_API_KEY;
  const summaryModel = process.env.LOOM_SUMMARY_MODEL ?? 'deepseek-flash';
  const summaryBaseUrl = process.env.LOOM_SUMMARY_BASE_URL ?? 'https://api.deepseek.com/v1';
  const summaryClient = summaryApiKey
    ? new OpenAiJsonClient({ apiKey: summaryApiKey, model: summaryModel, baseUrl: summaryBaseUrl })
    : undefined;
  let summarizer: StructuredSummarizer | undefined;
  if (!values['no-summary'] && summaryClient) {
    const baseSummarizer = createStructuredSummarizer(summaryClient, {
      onError: (err) => {
        console.error(
          '[摘要] 小模型调用失败，已降级为确定性压缩:',
          err instanceof Error ? err.message : String(err),
        );
      },
    });
    summarizer = async (messages, previous) => {
      const result = await baseSummarizer(messages, previous);
      if (result) {
        console.log(
          `\n[摘要] 已压缩 ${messages.length} 条旧消息：goal=${result.goal || '（无）'} · done=${result.done.length} · facts=${result.facts.length} · files=${Object.keys(result.files).length}`,
        );
      }
      return result;
    };
  }

  const embeddingProvider =
    process.env.LOOM_EMBEDDING_BASE_URL && summaryApiKey
      ? new OpenAiEmbeddingProvider({
          apiKey: process.env.LOOM_EMBEDDING_API_KEY ?? summaryApiKey,
          model: process.env.LOOM_EMBEDDING_MODEL ?? 'text-embedding-3-small',
          baseUrl: process.env.LOOM_EMBEDDING_BASE_URL,
        })
      : undefined;
  const searchStack = createSearchStack({
    workspaceRoot: repoRoot,
    ...(process.env.LOOM_INDEX_DIR ? { indexDir: process.env.LOOM_INDEX_DIR } : {}),
    ...(values['no-rerank'] || !summaryClient ? {} : { completionClient: summaryClient }),
    rerankModel: process.env.LOOM_RERANK_MODEL ?? summaryModel,
    ...(embeddingProvider ? { embeddingProvider } : {}),
    onRerankError: (err) => {
      console.error(
        '[rerank] 模型调用失败，保留启发式排序:',
        err instanceof Error ? err.message : String(err),
      );
    },
  });

  let runtime: AgentRuntime;
  try {
    runtime = new AgentRuntime({
      workspaceRoot: repoRoot,
      provider,
      approval,
      askUser,
      sessionId,
      promptVersion: selectPromptVersion(sessionId),
      eventLogPath,
      checkpointDir,
      sandboxTier,
      ...(values['remote-vm']
        ? { remoteVm: { endpoint: values['remote-vm'], token: process.env.LOOM_REMOTE_VM_TOKEN } }
        : {}),
      ...(cloudHypervisor ? { cloudHypervisor } : {}),
      auditLogPath,
      ...(quota ? { quota } : {}),
      summarizer,
      ...(searchStack.searchReranker ? { searchReranker: searchStack.searchReranker } : {}),
      embeddingProvider: searchStack.embeddingProvider,
      vectorStore: searchStack.vectorStore,
      globalSkillRoots: defaultGlobalSkillRoots(),
    });
  } catch (err) {
    rl.close();
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
    return;
  }

  let lastPlan = '';
  runtime.bus.subscribe((event) => {
    switch (event.type) {
      case 'session.state': {
        const todo = event.data.todo;
        const plan = todo
          .map(
            (item) =>
              `${item.status === 'done' ? '✓' : item.status === 'in_progress' ? '▶' : '○'} ${item.text}`,
          )
          .join('\n');
        if (todo.length > 0 && plan !== lastPlan) {
          lastPlan = plan;
          console.log(`\n[计划]\n${plan}`);
        }
        break;
      }
      case 'tool.call':
        console.log(`→ ${event.data.tool} ${JSON.stringify(event.data.input).slice(0, 140)} [${event.data.risk}]`);
        break;
      case 'tool.result':
        console.log(`  ${event.data.ok ? '✓' : '✗'} ${event.data.summary}`);
        break;
      case 'edit.proposed': {
        const diff = renderHunks(event.data.hunks);
        console.log(`\n[变更] ${event.data.file} (${event.data.beforeHash.slice(0, 7)} → ${event.data.afterHash.slice(0, 7)})`);
        if (diff.length > 0) console.log(diff);
        console.log('');
        break;
      }
      case 'task.replan':
        console.log(`[任务] 重规划(${event.data.reason}): ${event.data.detail}`);
        break;
      case 'edit.undone':
        if (event.data.restored.length === 0 && event.data.skipped.length === 0) break;
        console.log(
          `↩ 撤销（${event.data.mode === 'all' ? '全部' : '最近一次'}）：恢复 ${
            event.data.restored.join(', ') || '无'
          }${event.data.skipped.length > 0 ? `；跳过冲突 ${event.data.skipped.join(', ')}` : ''}`,
        );
        break;
      case 'workflow.started':
        console.log(
          `\n[工作流] 开始 ${event.data.runId}（${event.data.workflowId} · ${event.data.nodeCount} 节点）`,
        );
        break;
      case 'workflow.node':
        console.log(
          `  [节点] ${event.data.nodeId} ${event.data.status}` +
            (event.data.attempts > 1 ? ` #${event.data.attempts}` : '') +
            (event.data.error ? `：${event.data.error}` : ''),
        );
        break;
      case 'workflow.rollback':
        console.log(
          `  [回滚] ${event.data.failedNode} → ${event.data.toNode}（第 ${event.data.rollbacks} 次）`,
        );
        break;
      case 'workflow.control':
        console.log(
          `[工作流控制] ${event.data.action} ${event.data.ok ? '成功' : '失败'}` +
            (event.data.newRunId ? ` · 新运行 ${event.data.newRunId}` : '') +
            (event.data.files && event.data.files.length > 0
              ? ` · 文件 ${event.data.files.join(',')}`
              : '') +
            (event.data.error ? ` · ${event.data.error}` : ''),
        );
        break;
      case 'workflow.finished':
        console.log(
          `[工作流结束] ${event.data.runId} ${event.data.status} · ${event.data.usage.inputTokens} in / ${event.data.usage.outputTokens} out` +
            (event.data.error ? ` · ${event.data.error}` : ''),
        );
        break;
      case 'error':
        console.error(`! [${event.data.code}] ${event.data.message}`);
        break;
      case 'turn.finished':
        console.log(
          `\n[完成] ${event.data.outcome} · ${event.data.usage.inputTokens} in / ${event.data.usage.outputTokens} out tokens · ${event.data.durationMs}ms`,
        );
        break;
      default:
        break;
    }
  });

  console.log(`Loom · repo=${repoRoot} · provider=${provider.name} · sandbox=${runtime.sandbox.tier}`);
  console.log(`会话 ID: ${sessionId}${values.resume ? '（恢复模式）' : ''}`);
  console.log(
    `摘要模型: ${summarizer ? `${summaryModel} (${summaryBaseUrl})` : '未启用（设置 DEEPSEEK_API_KEY 或 LOOM_SUMMARY_API_KEY 启用）'}`,
  );
  console.log(
    `检索增强: vector=${searchStack.vectorLabel} · rerank=${searchStack.rerankLabel ?? 'off'} · embedding=${embeddingProvider ? embeddingProvider.name : searchStack.embeddingProvider.name}`,
  );
  if (eventLogPath) console.log(`会话事件日志: ${eventLogPath}`);
  if (auditLogPath) console.log(`审计日志: ${auditLogPath}`);
  if (quota) console.log(`配额限制: ${JSON.stringify(quota)}`);
  if (provider.name === 'mock') console.log('（演示模式：确定性脚本模型，不连接真实 LLM）');

  if (values['workflow-control'] !== undefined) {
    try {
      let raw: unknown;
      try {
        raw = JSON.parse(values['workflow-control']);
      } catch (err) {
        throw new Error(
          `--workflow-control 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('--workflow-control 必须是 JSON 对象');
      }
      const result = await runtime.controlWorkflow(
        parseWorkflowControlInput(raw as Record<string, unknown>),
      );
      console.log(`\n${formatWorkflowResult(result)}`);
      if (!result.ok) process.exitCode = 1;
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    } finally {
      rl.close();
      await runtime.close();
    }
    return;
  }

  if (values.workflow !== undefined) {
    try {
      const definition = await readWorkflowDefinitionFile(path.resolve(values.workflow));
      const inputs = parseWorkflowInputs(values['workflow-input']);
      const runId = values['workflow-run-id']?.trim() || undefined;
      const result = await runtime.runWorkflow({
        definition,
        ...(inputs ? { inputs } : {}),
        ...(runId ? { runId } : {}),
      });
      console.log(`\n${formatWorkflowResult(result)}`);
      if (!result.ok) process.exitCode = 1;
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    } finally {
      rl.close();
      await runtime.close();
    }
    return;
  }

  if (values.resume) {
    try {
      const result = await runtime.resumeTask();
      if (result.text.length > 0) console.log(`\n${result.text}\n`);
      if (result.outcome === 'error') process.exitCode = 1;
    } finally {
      rl.close();
      await runtime.close();
    }
    return;
  }

  const prompt = values.prompt ?? positionals.join(' ').trim();
  if (prompt.length > 0) {
    try {
      const result = await runtime.runTask(prompt);
      if (result.text.length > 0) console.log(`\n${result.text}\n`);
      if (result.outcome === 'error') process.exitCode = 1;
    } finally {
      rl.close();
      await runtime.close();
    }
    return;
  }

  console.log(
    '命令: /undo 撤销上次编辑 · /undo-all 撤销全部 · /resume 恢复中断会话 · /workflows 列出工作流 · /wf-run <文件> 运行工作流 · /wf <runId> <动作> [节点] [subtree|snapshot|none] 控制工作流 · /exit 退出',
  );
  try {
    while (true) {
      const line = (await rl.question('\n你> ')).trim();
      if (line.length === 0) continue;
      if (line === '/exit' || line === 'exit') break;
      if (line === '/undo') {
        const result = runtime.undoLastEdit();
        if (result.restored.length === 0 && result.skipped.length === 0) console.log('没有可撤销的编辑');
        continue;
      }
      if (line === '/undo-all') {
        const result = runtime.undoAllEdits();
        if (result.restored.length === 0 && result.skipped.length === 0) console.log('没有可撤销的编辑');
        continue;
      }
      if (line === '/resume') {
        const result = await runtime.resumeTask();
        if (result.text.length > 0) console.log(`\n${result.text}\n`);
        continue;
      }
      if (line === '/workflows') {
        const runs = runtime.listWorkflows();
        if (runs.length === 0) {
          console.log('暂无工作流运行');
        } else {
          for (const run of runs) {
            console.log(
              `${run.runId} · ${run.status} · ${run.workflowId} · 回滚 ${run.rollbacks} 次` +
                `${run.output ? ` · ${run.output.slice(0, 160)}` : ''}`,
            );
          }
        }
        continue;
      }
      if (line === '/wf-run' || line.startsWith('/wf-run ')) {
        const file = line.slice('/wf-run'.length).trim();
        if (file.length === 0) {
          console.log('用法: /wf-run <工作流定义 JSON 文件>');
          continue;
        }
        try {
          const definition = await readWorkflowDefinitionFile(path.resolve(file));
          const result = await runtime.runWorkflow({ definition });
          console.log(`\n${formatWorkflowResult(result)}`);
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
        }
        continue;
      }
      if (line === '/wf' || line.startsWith('/wf ')) {
        const parts = line.split(/\s+/);
        const runId = parts[1];
        const action = parts[2];
        const nodeId = parts[3];
        const filesArg = parts[4];
        if (!runId || !action) {
          console.log('用法: /wf <runId> <pause|resume|cancel|skip|retry|rewind|restore|fork> [节点] [subtree|snapshot|none]');
          continue;
        }
        try {
          const raw: Record<string, unknown> = { runId, action };
          if (nodeId) {
            if (action === 'skip' || action === 'retry') raw.nodeId = nodeId;
            else if (action === 'rewind' || action === 'restore') raw.toNode = nodeId;
            else if (action === 'fork') raw.fromNode = nodeId;
          }
          if (filesArg) raw.files = filesArg;
          else if (action === 'rewind' || action === 'restore') raw.files = 'none';
          const result = await runtime.controlWorkflow(parseWorkflowControlInput(raw));
          console.log(`\n${formatWorkflowResult(result)}`);
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
        }
        continue;
      }
      const result = await runtime.runTask(line);
      if (result.text.length > 0) console.log(`\n${result.text}\n`);
    }
  } finally {
    rl.close();
    await runtime.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
