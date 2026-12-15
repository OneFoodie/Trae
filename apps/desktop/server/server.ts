import { existsSync, readFileSync, statSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { selectPromptVersion, type StructuredSummarizer } from '@loom/context';
import {
  AnthropicProvider,
  classifyTaskIntent,
  createCriticRunner,
  DemoProvider,
  ModelRouter,
  OpenAiCompatibleProvider,
  OpenAiJsonClient,
  resolveRoleModels,
} from '@loom/gateway';
import { OpenAiEmbeddingProvider } from '@loom/indexer';
import {
  AgentRuntime,
  FileCheckpointStore,
  createSearchStack,
  createStructuredSummarizer,
  defaultGlobalSkillRoots,
  type ApprovalHandler,
  type ApprovalResult,
  type ApprovalReviewer,
  type AskUserHandler,
  type RunTaskResult,
} from '@loom/runtime';
import { probeSandboxCapabilities } from '@loom/sandbox';
import type { AccessMode, ModelProvider, ProviderStatus } from '@loom/protocol';
import { buildGovernanceReport } from './domain/governance.ts';
import { resolveSettings, type EffectiveSettings } from './domain/settings.ts';
import { deriveSessionTitle, reconstructHistory, type SessionMeta } from './domain/sessions.ts';
import { resolvePromptReferences } from './application/prompt-reference-resolver.ts';
import { AuthService } from './application/auth-service.ts';
import { MemoryService } from './application/memory-service.ts';
import { SettingsService } from './application/settings-service.ts';
import type { TerminalPort } from './application/ports.ts';
import { listDirectories, resolveFsRoots, resolveWorkspaceTarget } from './infrastructure/fs-browser.ts';
import {
  composePromptWithBlocks,
  listMcpServers,
  listSkills,
  readSkill,
} from './infrastructure/block-sources.ts';
import { extractBlockMarkers, parseUserBlocks } from './domain/blocks.ts';
import { DEFAULT_AGENTS } from '../shared/agent-profiles.ts';
import { createEntry, deleteEntry, renameEntry, revealEntry } from './infrastructure/workspace-ops.ts';
import { readAuditRecords } from './infrastructure/audit-reader.ts';
import { readGitDiff, readGitStatus } from './infrastructure/git.ts';
import { MemoryFileRepository } from './infrastructure/memory-file-repository.ts';
import { FileAuthRepository, NodePasswordHasher, NodeTokenFactory } from './infrastructure/auth-store.ts';
import { WorkspaceHistoryStore } from './infrastructure/workspace-history.ts';
import { SessionStore } from './infrastructure/session-store.ts';
import { FileSettingsRepository, loadSettingsFile } from './infrastructure/settings-file-store.ts';
import { TerminalManager } from './infrastructure/terminal.ts';
import { extractAuthToken, isAllowedApiOrigin, sendJson, serveStatic } from './interfaces/http/http-utils.ts';
import type {
  SessionSummaryDto,
  UiHttpContext,
  UiStateSnapshot,
} from './interfaces/http/server-context.ts';
import { handleAuthRoutes } from './interfaces/http/routes/auth-routes.ts';
import { handleGitRoutes } from './interfaces/http/routes/git-routes.ts';
import { handleGovernanceRoutes } from './interfaces/http/routes/governance-routes.ts';
import { handleSessionRoutes } from './interfaces/http/routes/session-routes.ts';
import { handleSettingsRoutes } from './interfaces/http/routes/settings-routes.ts';
import { handleTaskRoutes } from './interfaces/http/routes/task-routes.ts';
import { handleTerminalRoutes } from './interfaces/http/routes/terminal-routes.ts';
import { handleWorkspaceRoutes } from './interfaces/http/routes/workspace-routes.ts';
import { handleFsRoutes } from './interfaces/http/routes/fs-routes.ts';

export interface StartUiServerOptions {
  workspaceRoot?: string;
  port?: number;
  host?: string;
  provider?: ModelProvider;
  indexDir?: string;
  checkpointDir?: string;
  auditLogPath?: string;
  staticDir?: string;
  terminal?: TerminalManager;
  settingsPath?: string;
  sessionsDir?: string;
  /** 本地账号存储文件（默认 ~/.loom/auth.json）。 */
  authPath?: string;
  /** 是否启用服务端登录鉴权（默认 true；仅测试可关闭）。 */
  auth?: boolean;
  /** 最近工程目录存储文件（默认 ~/.loom/workspaces.json）。 */
  workspaceHistoryPath?: string;
}

export interface UiServerHandle {
  port: number;
  url: string;
  workspaceRoot: string | null;
  close: () => Promise<void>;
}

/**
 * 解析工作区：只接受显式参数或 LOOM_UI_REPO 且必须是已存在的目录；
 * 不再回退到 examples/sample-repo、项目根或 cwd，未指定时由用户在启动界面选择。
 */
export function resolveWorkspaceRoot(explicit?: string): string | undefined {
  const raw = explicit?.trim();
  if (!raw) return undefined;
  const resolved = path.resolve(raw);
  try {
    if (existsSync(resolved) && statSync(resolved).isDirectory()) return resolved;
  } catch {
    // 忽略不可访问路径，继续按未指定处理
  }
  console.warn(`[ui][workspace] 指定的工作区不存在或不是目录，已忽略: ${resolved}`);
  return undefined;
}

function loadEnvFile(filePath: string): void {
  if (!existsSync(filePath)) return;
  for (const raw of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key.length > 0 && process.env[key] === undefined) process.env[key] = value;
  }
}

function healthyStatus(provider: string): ProviderStatus {
  return { provider, degraded: false, offline: false, message: '' };
}

function createModelProvider(config: {
  apiKey: string;
  model: string;
  baseUrl: string;
  vendor?: string;
}): ModelProvider {
  if (config.vendor === 'anthropic') {
    return new AnthropicProvider({
      apiKey: config.apiKey,
      model: config.model,
      baseUrl: config.baseUrl,
    });
  }
  return new OpenAiCompatibleProvider({
    apiKey: config.apiKey,
    model: config.model,
    baseUrl: config.baseUrl,
  });
}

function buildProvider(settings: EffectiveSettings): { provider: ModelProvider; status: ProviderStatus } {
  if (settings.provider === 'openai') {
    if (settings.modelApiKey) {
      const primary = createModelProvider({
        apiKey: settings.modelApiKey,
        model: settings.modelName,
        baseUrl: settings.modelBaseUrl,
        vendor: settings.modelVendor,
      });
      const fallbackKey = process.env.LOOM_FALLBACK_MODEL_API_KEY?.trim();
      if (fallbackKey) {
        const fallback = createModelProvider({
          apiKey: fallbackKey,
          model: process.env.LOOM_FALLBACK_MODEL_NAME?.trim() || settings.modelName,
          baseUrl: process.env.LOOM_FALLBACK_MODEL_BASE_URL?.trim() || settings.modelBaseUrl,
          vendor: process.env.LOOM_FALLBACK_MODEL_VENDOR?.trim(),
        });
        const router = new ModelRouter({
          routes: [
            { name: 'primary', provider: primary },
            { name: 'fallback', provider: fallback },
          ],
          onFallback: (info) =>
            console.error(`[ui][gateway] 路由降级: ${info.from} → ${info.to}`),
        });
        return { provider: router, status: router.getStatus() };
      }
      return { provider: primary, status: healthyStatus(primary.name) };
    }
    console.error('[ui] 未配置模型 API Key（默认厂商 DeepSeek），回退演示 Provider');
    return {
      provider: new DemoProvider(),
      status: {
        provider: 'mock',
        degraded: true,
        offline: false,
        message: '未配置模型 API Key，已回退演示 Provider（可继续编辑但非真实推理）',
      },
    };
  }
  const demo = new DemoProvider();
  return { provider: demo, status: healthyStatus(demo.name) };
}

/** 组合根：初始化配置/基础设施，装配应用服务与 HTTP 接口层后启动桥接服务。 */
export async function startUiServer(options: StartUiServerOptions = {}): Promise<UiServerHandle> {
  const initialWorkspaceRoot = resolveWorkspaceRoot(options.workspaceRoot ?? process.env.LOOM_UI_REPO);
  const fsRoots = resolveFsRoots(process.env.LOOM_FS_ROOTS, initialWorkspaceRoot);
  const staticDir = path.resolve(
    options.staticDir ?? process.env.LOOM_UI_DIST ?? fileURLToPath(new URL('../dist', import.meta.url)),
  );
  const settingsPath =
    options.settingsPath ??
    process.env.LOOM_SETTINGS_FILE ??
    path.join(os.homedir(), '.loom', 'settings.json');
  const authEnabled = options.auth !== false;
  const authPath =
    options.authPath ??
    process.env.LOOM_AUTH_FILE ??
    path.join(os.homedir(), '.loom', 'auth.json');
  const authService = new AuthService(
    new FileAuthRepository(authPath),
    new NodePasswordHasher(),
    new NodeTokenFactory(),
  );
  const workspaceHistory = new WorkspaceHistoryStore(
    options.workspaceHistoryPath ??
      process.env.LOOM_WORKSPACES_FILE ??
      path.join(os.homedir(), '.loom', 'workspaces.json'),
  );
  const effectiveSettings = resolveSettings(await loadSettingsFile(settingsPath), process.env);
  let currentAccessMode: AccessMode = effectiveSettings.accessMode;
  const settingsService = new SettingsService(
    new FileSettingsRepository(settingsPath),
    process.env,
    (effective) => {
      currentAccessMode = effective.accessMode;
    },
  );
  const builtProvider = options.provider
    ? {
        provider: options.provider,
        status: options.provider.getStatus?.() ?? healthyStatus(options.provider.name),
      }
    : buildProvider(effectiveSettings);
  const provider = builtProvider.provider;
  let providerStatus: ProviderStatus = builtProvider.status;

  const summaryKey = effectiveSettings.summaryApiKey;
  const summaryModel = effectiveSettings.summaryModel;
  const summaryBaseUrl = effectiveSettings.summaryBaseUrl;
  const roleModels = resolveRoleModels({
    executorModel: effectiveSettings.modelName,
    summaryModel,
    rerankModel: effectiveSettings.rerankModel,
    ...(process.env.LOOM_CLASSIFIER_MODEL?.trim()
      ? { classifierModel: process.env.LOOM_CLASSIFIER_MODEL.trim() }
      : {}),
    ...(process.env.LOOM_CRITIC_MODEL?.trim() ? { criticModel: process.env.LOOM_CRITIC_MODEL.trim() } : {}),
  });
  const completionClient = summaryKey
    ? new OpenAiJsonClient({ apiKey: summaryKey, model: summaryModel, baseUrl: summaryBaseUrl })
    : undefined;
  const criticClient = summaryKey
    ? new OpenAiJsonClient({ apiKey: summaryKey, model: roleModels.critic, baseUrl: summaryBaseUrl })
    : undefined;
  const criticRunner = criticClient
    ? createCriticRunner(criticClient, {
        onError: (err) =>
          console.error('[ui][critic] 调用失败，跳过审阅:', err instanceof Error ? err.message : err),
      })
    : undefined;
  const APPROVAL_REVIEW_PROMPT = `你是 Loom 的审批风险审阅器。根据工具名、命令/参数与策略原因判断该操作是否可以自动批准。
只输出合法 JSON：{"decision":"approve|ask|deny","reason":"一句话理由"}
- 只读/低风险、可撤销、范围明确的操作可以 approve；
- 破坏性高、涉及删除/推送/系统配置/敏感数据或范围不清的操作返回 ask（交用户确认）或 deny；
- 不确定时返回 ask，不要臆测。`;
  const reviewApproval: ApprovalReviewer | undefined = completionClient
    ? async (request) => {
        try {
          const result = await completionClient.complete({
            messages: [
              { role: 'system', content: APPROVAL_REVIEW_PROMPT },
              {
                role: 'user',
                content: JSON.stringify({
                  tool: request.tool,
                  command: request.command,
                  reason: request.reason,
                  input: request.input,
                }).slice(0, 4000),
              },
            ],
          });
          const raw = result.text
            .trim()
            .replace(/^```(?:json)?\s*/i, '')
            .replace(/\s*```$/i, '');
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            return 'ask';
          }
          const decision =
            parsed !== null && typeof parsed === 'object'
              ? (parsed as { decision?: unknown }).decision
              : undefined;
          return decision === 'approve' || decision === 'deny' ? decision : 'ask';
        } catch (err) {
          console.error('[ui][approval-review] AI 审核失败，回退人工审批:', err instanceof Error ? err.message : err);
          return 'ask';
        }
      }
    : undefined;
  const summarizer: StructuredSummarizer | undefined = completionClient
    ? createStructuredSummarizer(completionClient, {
        onError: (err) =>
          console.error('[ui][摘要] 调用失败，降级确定性压缩:', err instanceof Error ? err.message : err),
      })
    : undefined;
  const embeddingProvider =
    effectiveSettings.embeddingBaseUrl && effectiveSettings.embeddingApiKey
      ? new OpenAiEmbeddingProvider({
          apiKey: effectiveSettings.embeddingApiKey,
          model: effectiveSettings.embeddingModel,
          baseUrl: effectiveSettings.embeddingBaseUrl,
        })
      : undefined;
  const searchOptions = {
    ...(options.indexDir ?? process.env.LOOM_INDEX_DIR
      ? { indexDir: options.indexDir ?? process.env.LOOM_INDEX_DIR }
      : {}),
    ...(summaryKey
      ? {
          completionClient: new OpenAiJsonClient({
            apiKey: summaryKey,
            model: roleModels.reranker,
            baseUrl: summaryBaseUrl,
          }),
        }
      : {}),
    rerankModel: effectiveSettings.rerankModel,
    ...(embeddingProvider ? { embeddingProvider } : {}),
    onRerankError: (err: unknown) =>
      console.error('[ui][rerank] 调用失败，保留启发式排序:', err instanceof Error ? err.message : err),
  };

  const pendingApprovals = new Map<string, (value: ApprovalResult) => void>();
  const approval: ApprovalHandler = (request) =>
    new Promise<ApprovalResult>((resolve) => {
      let settled = false;
      const finish = (value: ApprovalResult): void => {
        if (settled) return;
        settled = true;
        pendingApprovals.delete(request.callId);
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish({ approved: false }), 120_000);
      timer.unref();
      pendingApprovals.set(request.callId, finish);
    });

  const pendingQuestions = new Map<string, (value: string | null) => void>();
  const askUser: AskUserHandler = (request) =>
    new Promise<string | null>((resolve) => {
      let settled = false;
      const finish = (value: string | null): void => {
        if (settled) return;
        settled = true;
        pendingQuestions.delete(request.callId);
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), 300_000);
      timer.unref();
      pendingQuestions.set(request.callId, finish);
    });

  const checkpointDir =
    options.checkpointDir ??
    process.env.LOOM_CHECKPOINT_DIR ??
    path.join(os.homedir(), '.loom', 'checkpoints');
  const checkpoints = new FileCheckpointStore(checkpointDir);
  const sessionsDir =
    options.sessionsDir ??
    process.env.LOOM_SESSIONS_DIR ??
    path.join(os.homedir(), '.loom', 'sessions');
  const sessions = new SessionStore(sessionsDir);
  const auditDir = process.env.LOOM_AUDIT_DIR ?? path.join(sessionsDir, 'audit');
  let initialSessionId = '';

  const sseClients = new Set<ServerResponse>();
  const terminalClients = new Set<ServerResponse>();

  /** 工作区作用域：随目录切换整体重建，避免索引/终端/记忆残留旧根目录。 */
  interface WorkspaceScope {
    root: string;
    memoryService: MemoryService;
    searchStack: ReturnType<typeof createSearchStack>;
    terminals: TerminalPort;
  }

  const ownsTerminals = options.terminal === undefined;
  const createWorkspaceScope = async (root: string): Promise<WorkspaceScope> => ({
    root,
    memoryService: new MemoryService(new MemoryFileRepository(root)),
    searchStack: createSearchStack({ workspaceRoot: root, ...searchOptions }),
    terminals:
      options.terminal ??
      new TerminalManager({
        cwd: root,
        ...(effectiveSettings.terminalShell
          ? { shell: { file: effectiveSettings.terminalShell, args: [] } }
          : {}),
      }),
  });

  const disposeWorkspaceScope = (target: WorkspaceScope): void => {
    if (ownsTerminals) {
      try {
        target.terminals.dispose();
      } catch {
        // 终端释放失败不影响切换流程
      }
    }
    target.searchStack.vectorStore.close?.();
  };

  /** 未选择工程目录时 scope/runtime 为空，由前端工程目录选择页触发 switchWorkspace 懒创建。 */
  let scope: WorkspaceScope | undefined;
  let runtime: AgentRuntime | undefined;
  let activeMeta: SessionMeta | undefined;
  let sessionId = '';
  let unsubscribeBus: (() => void) | undefined;

  const requireScope = (): WorkspaceScope => {
    if (!scope) throw new Error('尚未选择工程目录');
    return scope;
  };
  const requireRuntime = (): AgentRuntime => {
    if (!runtime) throw new Error('尚未选择工程目录');
    return runtime;
  };

  let busy = false;
  let switchingSession = false;
  let activeController: AbortController | undefined;
  let metaSaveChain: Promise<void> = Promise.resolve();

  const queueMetaSave = (meta: SessionMeta): void => {
    const snapshot = { ...meta };
    metaSaveChain = metaSaveChain
      .then(() => sessions.save(snapshot))
      .catch((err) => {
        console.error('[ui][sessions] 保存会话元数据失败:', err instanceof Error ? err.message : String(err));
      });
  };
  const flushMetaSaves = async (): Promise<void> => {
    await metaSaveChain;
  };

  const broadcastEvent = (event: unknown): void => {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const handleSessionEvent = (
    meta: SessionMeta,
    event: { type: string; data?: Record<string, unknown> },
  ): void => {
    const now = Date.now();
    if (event.type === 'user.message') {
      if (meta.titleSource === 'default') {
        meta.title = deriveSessionTitle(String(event.data?.text ?? ''));
        meta.titleSource = 'auto';
      }
      meta.updatedAt = now;
      queueMetaSave(meta);
    } else if (event.type === 'turn.finished') {
      meta.updatedAt = now;
      queueMetaSave(meta);
    }
  };

  const auditLogPathFor = (sid: string): string =>
    options.auditLogPath && sid === initialSessionId
      ? options.auditLogPath
      : path.join(auditDir, `${sid}.jsonl`);

  const envTierRaw = (process.env.LOOM_SANDBOX_TIER ?? '').trim().toUpperCase();
  const sandboxTier =
    envTierRaw === 'A' || envTierRaw === 'B' || envTierRaw === 'C' ? envTierRaw : undefined;
  const buildRuntime = async (sid: string): Promise<AgentRuntime> => {
    const currentScope = requireScope();
    const history = reconstructHistory(await sessions.readEvents(sid));
    return new AgentRuntime({
      workspaceRoot: currentScope.root,
      provider,
      sessionId: sid,
      approval,
      askUser,
      checkpointDir,
      eventLogPath: sessions.eventsPathFor(sid),
      auditLogPath: auditLogPathFor(sid),
      traceLogPath: path.join(sessionsDir, 'traces', `${sid}.jsonl`),
      promptVersion: selectPromptVersion(sid),
      ...(sandboxTier ? { sandboxTier } : {}),
      ...(effectiveSettings.mcpServers.length > 0 ? { mcpServers: effectiveSettings.mcpServers } : {}),
      ...(criticRunner ? { critic: criticRunner } : {}),
      ...(history.length > 0 ? { initialHistory: history } : {}),
      ...(summarizer ? { summarizer } : {}),
      ...(currentScope.searchStack.searchReranker
        ? { searchReranker: currentScope.searchStack.searchReranker }
        : {}),
      embeddingProvider: currentScope.searchStack.embeddingProvider,
      vectorStore: currentScope.searchStack.vectorStore,
      globalSkillRoots: defaultGlobalSkillRoots(),
      getAccessMode: () => currentAccessMode,
      ...(reviewApproval ? { reviewApproval } : {}),
    });
  };

  const bindRuntime = (rt: AgentRuntime, meta: SessionMeta): (() => void) =>
    rt.bus.subscribe((event) => {
      if (event.type === 'provider.status') {
        providerStatus = (event.data as ProviderStatus) ?? providerStatus;
      }
      broadcastEvent(event);
      handleSessionEvent(meta, event as { type: string; data?: Record<string, unknown> });
    });

  // 仅当显式传入工作区（测试/CLI）时启动即打开；生产桌面端不设默认，由用户选择工程目录。
  if (initialWorkspaceRoot) {
    const initialScope = await createWorkspaceScope(initialWorkspaceRoot);
    scope = initialScope;
    const existingSessions = await sessions.list(initialScope.root);
    activeMeta =
      existingSessions.length > 0
        ? existingSessions[0]!
        : await sessions.create({ workspaceRoot: initialScope.root });
    sessionId = activeMeta.id;
    initialSessionId = sessionId;
    runtime = await buildRuntime(sessionId);
    unsubscribeBus = bindRuntime(runtime, activeMeta);
  }

  const closeEventStreams = (): void => {
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
  };

  const activateSession = async (target: SessionMeta): Promise<void> => {
    await flushMetaSaves();
    const nextRuntime = await buildRuntime(target.id);
    const previousRuntime = runtime;
    const previousUnsubscribe = unsubscribeBus;
    sessionId = target.id;
    activeMeta = target;
    runtime = nextRuntime;
    unsubscribeBus = bindRuntime(nextRuntime, target);
    previousUnsubscribe?.();
    if (previousRuntime) {
      try {
        await previousRuntime.close();
      } catch (err) {
        console.error('[ui][sessions] 关闭旧会话事件日志失败:', err instanceof Error ? err.message : String(err));
      }
    }
    closeEventStreams();
  };

  const switchWorkspace = async (target: string): Promise<UiStateSnapshot> => {
    const nextRoot = await resolveWorkspaceTarget(target, fsRoots);
    if (scope && nextRoot === scope.root) return snapshot();
    if (busy) throw new Error('当前有任务在运行，请等待完成后再切换工作区');
    if (switchingSession) throw new Error('会话切换中，请稍候');
    switchingSession = true;
    const previousScope = scope;
    const previousMeta = activeMeta;
    const previousSessionId = sessionId;
    const previousRuntime = runtime;
    const previousUnsubscribe = unsubscribeBus;
    let nextScope: WorkspaceScope | undefined;
    let nextRuntime: AgentRuntime | undefined;
    let nextUnsubscribe: (() => void) | undefined;
    try {
      await flushMetaSaves();
      nextScope = await createWorkspaceScope(nextRoot);
      scope = nextScope;
      const candidates = await sessions.list(nextRoot);
      const meta = candidates.length > 0 ? candidates[0]! : await sessions.create({ workspaceRoot: nextRoot });
      nextRuntime = await buildRuntime(meta.id);
      nextUnsubscribe = bindRuntime(nextRuntime, meta);
      sessionId = meta.id;
      activeMeta = meta;
      runtime = nextRuntime;
      unsubscribeBus = nextUnsubscribe;
      initialSessionId = meta.id;
      previousUnsubscribe?.();
      if (previousRuntime) {
        try {
          await previousRuntime.close();
        } catch (err) {
          console.error('[ui][workspace] 关闭旧运行时失败:', err instanceof Error ? err.message : String(err));
        }
      }
      if (previousScope) disposeWorkspaceScope(previousScope);
      for (const client of terminalClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      terminalClients.clear();
      closeEventStreams();
      await workspaceHistory.record(nextRoot);
      broadcastEvent({
        type: 'workspace.switched',
        data: { workspaceRoot: nextRoot, sessionId: meta.id },
      });
      return snapshot();
    } catch (err) {
      if (scope === nextScope) {
        scope = previousScope;
        activeMeta = previousMeta;
        sessionId = previousSessionId;
        runtime = previousRuntime;
        unsubscribeBus = previousUnsubscribe;
      }
      nextUnsubscribe?.();
      if (nextRuntime) {
        try {
          await nextRuntime.close();
        } catch {
          // ignore
        }
      }
      if (nextScope && nextScope !== previousScope) disposeWorkspaceScope(nextScope);
      throw err;
    } finally {
      switchingSession = false;
    }
  };

  const sessionSummary = (meta: SessionMeta): SessionSummaryDto => ({
    id: meta.id,
    title: meta.title,
    titleSource: meta.titleSource,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    workspaceRoot: meta.workspaceRoot,
  });

  const snapshot = (): UiStateSnapshot => {
    if (!scope || !runtime || !activeMeta) {
      return {
        sessionId: '',
        sessionTitle: '',
        workspaceRoot: null,
        workspaceName: '',
        needsWorkspace: true,
        provider: provider.name,
        providerStatus,
        promptVersion: selectPromptVersion(''),
        roles: roleModels,
        sandbox: '-',
        search: { vector: '-', rerank: null, embedding: '-' },
        summaryModel: summarizer ? summaryModel : null,
        state: 'idle',
        todo: [],
        busy,
        canResume: false,
        events: [],
      };
    }
    return {
      sessionId,
      sessionTitle: activeMeta.title,
      workspaceRoot: scope.root,
      workspaceName: path.basename(scope.root),
      needsWorkspace: false,
      provider: provider.name,
      providerStatus,
      promptVersion: selectPromptVersion(sessionId),
      roles: roleModels,
      sandbox: runtime.sandbox.tier,
      search: {
        vector: scope.searchStack.vectorLabel,
        rerank: scope.searchStack.rerankLabel ?? null,
        embedding: scope.searchStack.embeddingProvider.name,
      },
      summaryModel: summarizer ? summaryModel : null,
      state: runtime.currentState,
      todo: runtime.todos,
      busy,
      canResume: runtime.hasResumableSession(),
      events: runtime.events,
    };
  };

  const startTask = async (prompt: string, agentIdRaw?: unknown): Promise<RunTaskResult> => {
    const currentScope = requireScope();
    const activeRuntime = requireRuntime();
    if (!activeMeta) throw new Error('尚未选择工程目录');
    const workspaceRoot = currentScope.root;
    const currentSettings = await settingsService.getPublicSettings().catch(() => null);
    const agents =
      currentSettings && Array.isArray(currentSettings.agents) && currentSettings.agents.length > 0
        ? currentSettings.agents
        : DEFAULT_AGENTS;
    const requestedAgentId = typeof agentIdRaw === 'string' ? agentIdRaw.trim() : '';
    const agent =
      agents.find((item) => item.id === requestedAgentId) ??
      agents.find((item) => item.id === (currentSettings?.defaultAgent ?? '')) ??
      agents[0];
    busy = true;
    activeController = new AbortController();
    try {
      const markers = extractBlockMarkers(prompt);
      const blocks = parseUserBlocks(prompt);
      // 先落盘用户消息（保留原始输入与结构化块），保证消息列表不丢失。
      activeRuntime.bus.append(sessionId, 'user.message', {
        text: prompt,
        displayText: markers.text,
        ...(agent ? { agentId: agent.id, agentName: agent.name } : {}),
        ...(blocks.length > 0 ? { blocks } : {}),
      });
      for (const name of markers.skills) {
        try {
          const skill = await readSkill(workspaceRoot, name);
          activeRuntime.bus.append(sessionId, 'skill.loaded', {
            name: skill.info.name,
            ok: true,
            description: skill.info.description,
            chars: skill.content.length,
          });
        } catch (err) {
          activeRuntime.bus.append(sessionId, 'skill.loaded', {
            name,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      const mcpCatalog = listMcpServers(effectiveSettings);
      for (const name of markers.mcp) {
        const server = mcpCatalog.find((item) => item.name === name);
        activeRuntime.bus.append(
          sessionId,
          'mcp.selected',
          server
            ? { name, transport: server.transport, ok: true }
            : { name, ok: false, error: '未配置该 MCP 服务器' },
        );
      }
      const composedPrompt = await composePromptWithBlocks(prompt, {
        workspaceRoot,
        settings: effectiveSettings,
      });
      // 仅当所选智能体配置了附加指令时才前置附加；默认开发模式为空，不做任何额外处理。
      const instruction = agent?.instruction.trim() ?? '';
      const effectivePrompt = instruction.length > 0 ? `${instruction}\n\n${composedPrompt}` : composedPrompt;
      const classification = classifyTaskIntent(effectivePrompt);
      activeRuntime.bus.append(sessionId, 'task.classified', classification);
      const references = await resolvePromptReferences(markers.text, {
        workspace: activeRuntime.sandbox.workspace,
        searchSymbol: (query) => activeRuntime.codeIndex.search(query, { limit: 5 }),
        git: {
          status: () => readGitStatus(workspaceRoot),
          diff: (relPath, opts) =>
            readGitDiff(workspaceRoot, relPath, activeRuntime.sandbox.workspace, { staged: opts.staged }),
        },
      });
      const result = await activeRuntime.runTask(effectivePrompt, {
        signal: activeController.signal,
        retrieval: classification.needsRetrieval,
        ...(references.length > 0 ? { references } : {}),
      });
      await flushMetaSaves();
      return result;
    } finally {
      busy = false;
      activeController = undefined;
    }
  };

  const resumeTask = async (): Promise<RunTaskResult> => {
    const activeRuntime = requireRuntime();
    busy = true;
    activeController = new AbortController();
    try {
      const result = await activeRuntime.resumeTask({ signal: activeController.signal });
      await flushMetaSaves();
      return result;
    } finally {
      busy = false;
      activeController = undefined;
    }
  };

  const stopTask = (): void => {
    activeController?.abort();
  };

  const ctx: UiHttpContext = {
    get workspaceRoot() {
      return requireScope().root;
    },
    hasWorkspace: () => scope !== undefined,
    staticDir,
    sessionsDir,
    auditDir,
    settingsService,
    authService,
    get memoryService() {
      return requireScope().memoryService;
    },
    sessions,
    get terminals() {
      return requireScope().terminals;
    },
    checkpoints,
    sseClients,
    terminalClients,
    pendingApprovals,
    pendingQuestions,
    getProvider: () => provider,
    getProviderStatus: () => providerStatus,
    setProviderStatus: (status) => {
      providerStatus = status;
    },
    refreshProviderStatus: () => {
      providerStatus = provider.getStatus?.() ?? healthyStatus(provider.name);
      return providerStatus;
    },
    getRuntime: () => requireRuntime(),
    getSessionId: () => sessionId,
    getActiveMeta: () => {
      if (!activeMeta) throw new Error('尚未选择工程目录');
      return activeMeta;
    },
    listDirectories: (requested) => listDirectories(requested, fsRoots),
    switchWorkspace,
    listRecentWorkspaces: () => workspaceHistory.list(),
    listSkills: () => listSkills(requireScope().root),
    readSkill: (name) => readSkill(requireScope().root, name),
    listMcpServers: () => listMcpServers(effectiveSettings),
    createEntry: (input, kind) => createEntry(requireScope().root, input, kind),
    renameEntry: (input, newName) => renameEntry(requireScope().root, input, newName),
    deleteEntry: (input) => deleteEntry(requireScope().root, input),
    revealEntry: (input) => revealEntry(requireScope().root, input),
    isBusy: () => busy,
    isSwitchingSession: () => switchingSession,
    setSwitchingSession: (value) => {
      switchingSession = value;
    },
    snapshot,
    sessionSummary,
    queueMetaSave,
    flushMetaSaves,
    broadcastEvent,
    activateSession,
    auditLogPathFor,
    startTask: (prompt, agentId) => startTask(prompt, agentId),
    resumeTask,
    stopTask,
    getGovernanceReport: async () => {
      const currentSessionId = sessionId;
      const currentRuntime = requireRuntime();
      const auditFile = auditLogPathFor(currentSessionId);
      const auditRecords = await readAuditRecords(auditFile);
      return buildGovernanceReport({
        sessionId: currentSessionId,
        tier: currentRuntime.sandbox.tier,
        capability: probeSandboxCapabilities(),
        events: currentRuntime.events,
        auditRecords,
        auditFile,
      });
    },
    readGitStatus: () => readGitStatus(requireScope().root),
    readGitDiff: (relPath, staged) =>
      readGitDiff(requireScope().root, relPath, requireRuntime().sandbox.workspace, { staged }),
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    });
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isAllowedApiOrigin(req.headers.origin)) {
      sendJson(res, 403, { error: '来源不受信任，已拒绝请求' });
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'content-type, authorization, x-loom-token',
      });
      res.end();
      return;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    const { pathname } = url;
    if (pathname.startsWith('/api/')) {
      if (authEnabled && !pathname.startsWith('/api/auth/')) {
        const token = extractAuthToken(req, url);
        const username = await authService.authenticate(token);
        if (!username) {
          sendJson(res, 401, { error: '未登录或登录已过期' });
          return;
        }
      }
      const workspaceAllows = new Set([
        '/api/state',
        '/api/fs/list',
        '/api/workspace/switch',
        '/api/workspace/recent',
      ]);
      if (
        !scope &&
        !pathname.startsWith('/api/auth/') &&
        !workspaceAllows.has(pathname)
      ) {
        sendJson(res, 409, { error: '尚未选择工程目录' });
        return;
      }
    }
    const routes = [
      handleAuthRoutes,
      handleWorkspaceRoutes,
      handleFsRoutes,
      handleGitRoutes,
      handleGovernanceRoutes,
      handleSessionRoutes,
      handleSettingsRoutes,
      handleTerminalRoutes,
      handleTaskRoutes,
    ];
    for (const handler of routes) {
      if (await handler(req, res, url, ctx)) return;
    }
    if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
      serveStatic(res, url.pathname, staticDir);
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 8787, options.host ?? '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : (options.port ?? 8787);

  return {
    port,
    url: `http://${options.host ?? '127.0.0.1'}:${port}`,
    get workspaceRoot() {
      return scope?.root ?? null;
    },
    close: async () => {
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      for (const client of terminalClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      terminalClients.clear();
      if (scope) disposeWorkspaceScope(scope);
      for (const finish of pendingApprovals.values()) finish({ approved: false });
      activeController?.abort();
      unsubscribeBus?.();
      unsubscribeBus = undefined;
      await flushMetaSaves();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (runtime) await runtime.close();
    },
  };
}

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  loadEnvFile(path.resolve('.env'));
  const port = Number(process.env.LOOM_UI_PORT ?? 8787);
  startUiServer({ workspaceRoot: process.env.LOOM_UI_REPO, port })
    .then((handle) => {
      console.log(`Loom UI: ${handle.url} （浏览器直接打开此地址）`);
      console.log(`Loom API: ${handle.url}/api · repo=${handle.workspaceRoot ?? '(未选择工程目录)'}`);
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
