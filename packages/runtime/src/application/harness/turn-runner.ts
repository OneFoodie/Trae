import type {
  AnyLoomEvent,
  ModelMessage,
  ToolResult,
  Usage,
} from '@loom/protocol';
import { classifyTaskIntent } from '@loom/protocol';
import type { ContextSkill } from '@loom/context';
import type { SpawnAgentInput, ToolContext } from '@loom/tools';
import { mergeQuotaWithPolicy, resolveBudgetPolicy } from '../../domain/harness/budget-policy.ts';
import { quotaExceeded } from '../../domain/quota.ts';
import { addUsage, stableStringify, TurnStallDetector } from '../../domain/task-loop.ts';
import type { RunOutcome, RunTaskOptions, RunTaskResult } from '../contracts.ts';
import { processToolRound, rejectCallsForQuota } from './action-stage.ts';
import type { TurnHost, TurnState } from './turn-host.ts';

/**
 * 主循环骨架：负责一轮任务的准备、步骤推进、配额/停滞判定与收尾。
 * 具体职责下沉到各阶段服务：上下文装配、模型推理、工具执行、验证审阅。
 */
export async function runTurn(
  host: TurnHost,
  userText: string | undefined,
  opts: RunTaskOptions,
  resume: boolean,
): Promise<RunTaskResult> {
  const startedAt = Date.now();
  const runId = `${host.sessionId}-${startedAt}`;
  const auditEvents: AnyLoomEvent[] = [];
  const unsubscribeAudit = host.auditEventsEnabled
    ? host.bus.subscribe((event) => {
        if (event.seq > 0) auditEvents.push(event);
      })
    : undefined;
  const maxReplans = opts.maxReplans ?? host.maxReplans;
  let replanAttempts = 0;
  let toolArgRetries = 0;
  let todoReminders = 0;
  let verifyRounds = 0;
  let stallAskUserTried = false;
  const seenRoundSignatures = new Set<string>();
  const stallDetector = new TurnStallDetector();
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (opts.signal?.aborted) controller.abort();
  else opts.signal?.addEventListener('abort', onAbort, { once: true });

  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  let outcome: RunOutcome = 'max_steps';
  let finalText = '';
  const state: TurnState = { openCalls: [] };

  if (resume) {
    const checkpoint = host.loadCheckpoint();
    if (!checkpoint || checkpoint.status === 'completed') {
      opts.signal?.removeEventListener('abort', onAbort);
      const message = `没有可恢复的会话检查点: ${host.sessionId}`;
      host.emit('error', { code: 'NO_CHECKPOINT', message, retryable: false });
      host.setState('idle');
      host.emit('turn.finished', { usage, durationMs: Date.now() - startedAt, outcome: 'error' });
      unsubscribeAudit?.();
      host.appendAudit({
        runId,
        events: auditEvents,
        startedAt,
        durationMs: Date.now() - startedAt,
        outcome: 'error',
        usage,
      });
      return { outcome: 'error', text: message, usage };
    }
    const history = host.getHistory();
    history.length = 0;
    history.push(...checkpoint.messages);
    host.setTodo([...checkpoint.todo]);
    host.setSessionUsage({ ...checkpoint.usage });
    host.setSessionToolCalls(
      history.reduce((sum, message) => sum + (message.toolCalls?.length ?? 0), 0),
    );
    state.openCalls = checkpoint.openCalls;
  } else {
    host.getHistory().push({
      role: 'user',
      content: userText ?? '',
      ...(opts.images && opts.images.length > 0
        ? { images: opts.images.map((image) => ({ ...image })) }
        : {}),
    });
  }

  const lastUserContent = (): string => {
    const history = host.getHistory();
    for (let i = history.length - 1; i >= 0; i--) {
      const message = history[i]!;
      if (message.role === 'user') return message.content;
    }
    return '';
  };
  const classification = classifyTaskIntent(userText ?? lastUserContent());
  const policy = resolveBudgetPolicy(classification);
  const maxSteps = opts.maxSteps ?? Math.min(host.maxSteps, policy.maxSteps);
  host.emit('budget.policy', { ...policy, maxSteps });

  const projectRules = await host.resolveProjectRules();
  const projectMemory = await host.resolveProjectMemory();
  const skills = await host.loadProjectSkills();
  const skillCatalog: ContextSkill[] = [...skills.values()].map((skill) => ({
    name: skill.name,
    description: skill.description,
  }));
  const taskReferences = opts.references ?? [];
  await host.connectMcpIfNeeded();

  let spawnedSubagents = 0;
  const spawnSubagent = (input: SpawnAgentInput): Promise<ToolResult> => {
    if (spawnedSubagents >= policy.maxSubagents) {
      return Promise.resolve({
        ok: false,
        summary: `子代理数量超出本轮预算上限（${policy.maxSubagents}）`,
        content: [],
        retryable: false,
        metrics: { ms: 0, bytes: 0, truncated: false },
      });
    }
    spawnedSubagents++;
    return host.subagentPool.spawn(input, {
      signal: controller.signal,
      skills,
      maxStepsCap: policy.subagentMaxSteps,
    });
  };
  const toolCtx: ToolContext = host.buildToolContext({
    signal: controller.signal,
    skills,
    spawnAgent: spawnSubagent,
  });

  try {
    host.setForcedApproval(policy.requiresApproval);
    host.beginApprovalAttempt();
    if (resume && state.openCalls.length > 0) {
      await host.toolExecutor.reconcileOpenCalls(state.openCalls, toolCtx);
      state.openCalls = [];
      host.saveCheckpoint('running', usage, state.openCalls);
    } else if (!resume) {
      host.saveCheckpoint('running', usage, state.openCalls);
    }

    for (let step = 0; step < maxSteps; step++) {
      if (controller.signal.aborted) {
        outcome = 'aborted';
        break;
      }
      host.recordConsumption({ steps: 1 });
      const effectiveQuota = mergeQuotaWithPolicy(host.getQuota(), policy);
      if (
        effectiveQuota.maxDurationMs !== undefined &&
        Date.now() - startedAt > effectiveQuota.maxDurationMs
      ) {
        const reason = `运行时长配额超限：${Date.now() - startedAt}ms > ${effectiveQuota.maxDurationMs}ms`;
        host.emit('error', { code: 'QUOTA_EXCEEDED', message: reason, retryable: false });
        outcome = 'error';
        finalText = `配额超限：${reason}`;
        break;
      }

      const assembled = await host.contextStage.assembleTurn({
        history: host.getHistory(),
        todo: host.getTodo(),
        ...(projectRules ? { projectRules } : {}),
        ...(projectMemory ? { projectMemory } : {}),
        skills: skillCatalog,
        references: taskReferences,
        ...(opts.retrieval !== undefined ? { retrieval: opts.retrieval } : {}),
      });
      host.setBudget(assembled.budget);
      if (assembled.budget.compacted) {
        const history = host.getHistory();
        history.length = 0;
        history.push(...assembled.persistent);
      }
      host.setState('thinking');
      host.emit('budget.update', {
        used: assembled.budget.used,
        limit: assembled.budget.limit,
        compacted: assembled.budget.compacted,
        ...(assembled.budget.breakdown ? { breakdown: assembled.budget.breakdown } : {}),
        ...(assembled.elision ? { elision: assembled.elision } : {}),
      });
      if (assembled.elision) {
        host.emit('context.elided', assembled.elision);
      }

      const inference = await host.inferenceStage.run({
        messages: assembled.messages,
        tools: host.getToolSpecs(),
        signal: controller.signal,
      });
      if (!inference.ok) {
        if (inference.aborted) {
          outcome = 'aborted';
          break;
        }
        const info = inference.info;
        // 工具参数格式错误：不判为模型离线，把错误反馈给模型让其修正后重试。
        if (info.kind === 'tool_arguments' && toolArgRetries < 2) {
          toolArgRetries++;
          if (inference.text.length > 0 || inference.reasoning.length > 0) {
            host.getHistory().push({
              role: 'assistant',
              content: inference.text,
              ...(inference.reasoning.length > 0 ? { reasoning: inference.reasoning } : {}),
            });
          }
          host.getHistory().push({
            role: 'system',
            content: `[工具调用错误] ${info.message}。请修正工具调用参数，重新输出合法的工具调用（arguments 必须是 JSON 对象）。`,
          });
          host.emit('error', { code: info.code, message: info.message, retryable: true });
          host.saveCheckpoint('running', usage, state.openCalls);
          continue;
        }
        const offline = host.inferenceStage.reportProviderFailure(info);
        host.emit('error', {
          code: info.code,
          message: info.message,
          retryable: info.retryable,
        });
        outcome = 'error';
        finalText = offline
          ? `模型服务不可用，已进入离线模式：${info.message}`
          : `模型调用失败（${info.kind}）：${info.message}`;
        break;
      }
      host.inferenceStage.syncProviderStatus();
      const assistantText = inference.text;
      const assistantReasoning = inference.reasoning;
      const calls = inference.calls;
      const stopReason = inference.stopReason;
      const stepUsage = inference.usage;

      usage.inputTokens += stepUsage.inputTokens;
      usage.outputTokens += stepUsage.outputTokens;
      host.recordConsumption({
        inputTokens: stepUsage.inputTokens,
        outputTokens: stepUsage.outputTokens,
      });

      if (controller.signal.aborted) {
        outcome = 'aborted';
        break;
      }

      if (assistantText.length > 0 || calls.length > 0 || assistantReasoning.length > 0) {
        const assistantMsg: ModelMessage = {
          role: 'assistant',
          content: assistantText,
          ...(assistantReasoning.length > 0 ? { reasoning: assistantReasoning } : {}),
        };
        if (calls.length > 0) assistantMsg.toolCalls = calls;
        host.getHistory().push(assistantMsg);
      }

      const sessionUsage = host.getSessionUsage();
      const tokenQuotaError = quotaExceeded(effectiveQuota, {
        tokens:
          sessionUsage.inputTokens +
          sessionUsage.outputTokens +
          usage.inputTokens +
          usage.outputTokens,
        toolCalls: 0,
        durationMs: 0,
      });
      if (tokenQuotaError) {
        rejectCallsForQuota(host, calls, tokenQuotaError);
        outcome = 'error';
        finalText = `配额超限：${tokenQuotaError}`;
        break;
      }

      if (calls.length === 0 || stopReason !== 'tool_use') {
        const pendingTodo = host.getTodo().some((item) => item.status !== 'done');
        if (pendingTodo && todoReminders < 1) {
          todoReminders++;
          host.getHistory().push({
            role: 'system',
            content:
              '[任务验收] 计划中仍有未完成项。请确认是否已完成：若已完成请更新 todo；若未完成请继续执行；若需要用户决策请提问。',
          });
          host.emit('task.replan', { reason: 'pending_todo', detail: '结束回合时仍有未完成 todo' });
          host.saveCheckpoint('running', usage, state.openCalls);
          continue;
        }
        const verifyPolicy = host.getVerifyPolicy();
        const verify = await host.verifyStage.evaluate({
          round: verifyRounds + 1,
          events: auditEvents,
          finalText: assistantText,
          todo: host.getTodo(),
          policy: verifyPolicy,
          signal: controller.signal,
          runCommand: (command, signal) => host.runVerifyCommand(command, signal),
        });
        if (!verify.ok) {
          const issueText = verify.issues.map((issue) => issue.message).join('；');
          if (verifyRounds < verifyPolicy.maxRounds) {
            verifyRounds++;
            host.getHistory().push({
              role: 'system',
              content: `[验证未通过] ${issueText}。请修复上述问题后重新给出最终答复。`,
            });
            host.emit('task.replan', {
              reason: 'verification',
              detail: issueText.slice(0, 300),
            });
            host.saveCheckpoint('running', usage, state.openCalls);
            continue;
          }
          outcome = 'verification_failed';
          finalText = assistantText;
          host.emit('error', {
            code: 'VERIFICATION_FAILED',
            message: issueText.slice(0, 500),
            retryable: false,
          });
          break;
        }
        finalText = assistantText;
        outcome = 'completed';
        break;
      }

      if (
        effectiveQuota.maxToolCalls !== undefined &&
        host.getSessionToolCalls() + calls.length > effectiveQuota.maxToolCalls
      ) {
        const reason = `工具调用配额超限：${host.getSessionToolCalls() + calls.length} > ${effectiveQuota.maxToolCalls}`;
        rejectCallsForQuota(host, calls, reason);
        outcome = 'error';
        finalText = `配额超限：${reason}`;
        break;
      }

      const todoBefore = JSON.stringify(host.getTodo());
      const results = await processToolRound(host, {
        calls,
        toolCtx,
        signal: controller.signal,
        usage,
        state,
      });

      let resultJoined = '';
      let errorSignature = '';
      for (const call of calls) {
        const result = results.get(call.callId)?.result;
        if (!result) continue;
        const contentText = result.content.map((block) => block.text).join('');
        resultJoined += `${result.ok}:${result.summary}:${contentText.length}:${contentText.slice(0, 120)}|`;
        if (!result.ok) errorSignature += `${result.summary.slice(0, 80)}|`;
      }
      const toolSignature = calls
        .map((call) => `${call.tool}:${stableStringify(call.input)}`)
        .sort()
        .join('|');
      const roundSignature = `${toolSignature}=>${resultJoined}`;
      const filesChanged = [...results.values()].some(
        (processed) => (processed.result.changes?.length ?? 0) > 0,
      );
      const todoChanged = JSON.stringify(host.getTodo()) !== todoBefore;
      const isNewInfo = !seenRoundSignatures.has(roundSignature);
      seenRoundSignatures.add(roundSignature);
      const progress = filesChanged || todoChanged || isNewInfo;
      const stall = stallDetector.recordRound(roundSignature, errorSignature, progress);
      if (stall.stalled) {
        if (replanAttempts < maxReplans) {
          replanAttempts++;
          stallDetector.resetAfterReplan();
          host.getHistory().push({
            role: 'system',
            content: `[任务重规划] 检测到${stall.reason}。请停止重复相同调用，换一种方案或向用户提问；若继续重复将终止任务。`,
          });
          host.emit('task.replan', { reason: stall.code, detail: stall.reason });
          host.saveCheckpoint('running', usage, state.openCalls);
          continue;
        }
        if (!stallAskUserTried && host.hasAskUser()) {
          stallAskUserTried = true;
          stallDetector.resetAfterReplan();
          host.getHistory().push({
            role: 'system',
            content: `[任务停滞] 检测到${stall.reason}。请调用 ask_user 工具向用户确认下一步方向，或明确换一种方案；继续重复将被终止。`,
          });
          host.emit('task.replan', { reason: 'ask_user', detail: stall.reason });
          host.saveCheckpoint('running', usage, state.openCalls);
          continue;
        }
        outcome = 'stalled';
        finalText = `任务陷入停滞：${stall.reason}`;
        host.emit('task.stalled', { code: stall.code, reason: stall.reason });
        host.emit('error', { code: 'TASK_STALLED', message: stall.reason, retryable: false });
        break;
      }
    }
  } catch (err) {
    outcome = 'error';
    const message = err instanceof Error ? err.message : String(err);
    finalText = finalText || message;
    host.emit('error', { code: 'RUNTIME_ERROR', message, retryable: false });
  } finally {
    host.setForcedApproval(false);
    opts.signal?.removeEventListener('abort', onAbort);
    host.setSessionUsage(addUsage(host.getSessionUsage(), usage));
    if (outcome === 'completed') {
      host.removeCheckpoint();
    } else {
      host.saveCheckpoint(outcome, { inputTokens: 0, outputTokens: 0 }, state.openCalls);
    }
    host.setState('idle');
    host.emit('turn.finished', {
      usage,
      durationMs: Date.now() - startedAt,
      outcome,
    });
    unsubscribeAudit?.();
    host.appendAudit({
      runId,
      events: auditEvents,
      startedAt,
      durationMs: Date.now() - startedAt,
      outcome,
      usage,
    });
    host.recordTrace(auditEvents);
  }

  return { outcome, text: finalText, usage };
}
