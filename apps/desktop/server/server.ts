import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { selectPromptVersion, wrapUntrusted, type StructuredSummarizer } from '@loom/context';
import {
  AnthropicProvider,
  classifyTaskIntent,
  createCriticRunner,
  DemoProvider,
  describeCapabilityDegradations,
  ModelRouter,
  OpenAiCompatibleProvider,
  OpenAiJsonClient,
  resolveModelCapabilities,
  resolveRoleModels,
} from '@loom/gateway';
import { CodeIndex, OpenAiEmbeddingProvider } from '@loom/indexer';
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
  type QuotaLimits,
  type RunTaskResult,
  type RunWorkflowInput,
  type SearchStackOptions,
  type WorkflowToolResult,
} from '@loom/runtime';
import { probeSandboxCapabilities } from '@loom/sandbox';
import type { AccessMode, AnyLoomEvent, ModelImagePart, ModelProvider, ProviderStatus } from '@loom/protocol';
import { buildGovernanceReport } from './domain/governance.ts';
import { resolveSettings, type EffectiveSettings } from './domain/settings.ts';
import { deriveSessionTitle, reconstructHistory, validateSessionTitle, type SessionMeta } from './domain/sessions.ts';
import { resolvePromptReferences } from './application/prompt-reference-resolver.ts';
import { AuthService } from './application/auth-service.ts';
import { MemoryService } from './application/memory-service.ts';
import { SettingsService } from './application/settings-service.ts';
import type { TerminalPort } from './application/ports.ts';
import { listDirectories, resolveFsRoots, resolveWorkspaceTarget } from './infrastructure/fs-browser.ts';
import {
  composePromptWithBlocks,
  composePromptWithSegments,
  listMcpServers,
  listSkills,
  readSkill,
} from './infrastructure/block-sources.ts';
import {
  extractBlockMarkers,
  parseStructuredInput,
  parseUserBlocks,
  serializeSegments,
  type UserBlock,
} from './domain/blocks.ts';
import type { ContextNotice } from './domain/context-notices.ts';
import { DEFAULT_AGENTS } from '../shared/agent-profiles.ts';
import { createEntry, deleteEntry, renameEntry, revealEntry, revealWorkspaceRoot } from './infrastructure/workspace-ops.ts';
import { readAuditRecords } from './infrastructure/audit-reader.ts';
import { readGitDiff, readGitStatus } from './infrastructure/git.ts';
import { MemoryFileRepository } from './infrastructure/memory-file-repository.ts';
import { FileAuthRepository, NodePasswordHasher, NodeTokenFactory } from './infrastructure/auth-store.ts';
import { WorkspaceHistoryStore } from './infrastructure/workspace-history.ts';
import { SessionStore } from './infrastructure/session-store.ts';
import { FileAttachmentStore } from './infrastructure/attachment-store.ts';
import { FileSettingsRepository, loadSettingsFile } from './infrastructure/settings-file-store.ts';
import { TerminalManager } from './infrastructure/terminal.ts';
import { extractAuthToken, isAllowedApiOrigin, sendJson, serveStatic } from './interfaces/http/http-utils.ts';
import type {
  LaunchedTask,
  SessionSummaryDto,
  TaskStatusDto,
  UiHttpContext,
  UiStateSnapshot,
} from './interfaces/http/server-context.ts';
import { handleAttachmentRoutes } from './interfaces/http/routes/attachments-routes.ts';
import { handleAuthRoutes } from './interfaces/http/routes/auth-routes.ts';
import { handleGitRoutes } from './interfaces/http/routes/git-routes.ts';
import { handleGovernanceRoutes } from './interfaces/http/routes/governance-routes.ts';
import { handleSessionRoutes } from './interfaces/http/routes/session-routes.ts';
import { handleSettingsRoutes } from './interfaces/http/routes/settings-routes.ts';
import { handleTaskRoutes } from './interfaces/http/routes/task-routes.ts';
import { handleTerminalRoutes } from './interfaces/http/routes/terminal-routes.ts';
import { handleWorkflowRoutes } from './interfaces/http/routes/workflow-routes.ts';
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
  /** 图片附件存储目录（默认 <sessionsDir>/attachments）。 */
  attachmentsDir?: string;
  /** F-20 测试/扩展注入：按模型名创建 Provider（用于验证按智能体/角色模型路由）。 */
  providerFactory?: (model: string) => ModelProvider;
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

function toQuotaLimits(settings: EffectiveSettings): QuotaLimits | undefined {
  const limits: QuotaLimits = {};
  if (settings.quotaMaxTokens > 0) limits.maxTokens = settings.quotaMaxTokens;
  if (settings.quotaMaxToolCalls > 0) limits.maxToolCalls = settings.quotaMaxToolCalls;
  if (settings.quotaMaxDurationMs > 0) limits.maxDurationMs = settings.quotaMaxDurationMs;
  return Object.keys(limits).length > 0 ? limits : undefined;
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

const MAX_SINGLE_TASK_ATTACHMENT_CHARS = 12_000;
const MAX_TASK_ATTACHMENT_CHARS = 30_000;

/**
 * F-18 文本附件摘要：短文件原样返回；超长时按模型上下文能力生成首尾保留的结构化摘要，
 * 避免直接截断丢失文件尾部信息。
 */
function summarizeAttachmentText(
  name: string,
  rawText: string,
  options: { maxChars: number; longContext: boolean },
): { text: string; truncated: boolean } {
  const maxChars = options.longContext ? options.maxChars : Math.min(6000, options.maxChars);
  if (rawText.length <= maxChars) return { text: rawText, truncated: false };
  const lines = rawText.split(/\r?\n/);
  const headLen = Math.min(Math.floor(maxChars * 0.65), 8000);
  const tailLen = Math.min(Math.floor(maxChars * 0.25), 3000);
  const head = rawText.slice(0, headLen);
  const tail = rawText.slice(Math.max(headLen, rawText.length - tailLen));
  const text = [
    `[文件摘要] ${name}`,
    `总字符数：${rawText.length}，总行数：${lines.length}（按${options.longContext ? '长上下文' : '普通上下文'}预算压缩）`,
    '--- 文件开头 ---',
    head,
    '--- 中间内容省略 ---',
    '--- 文件结尾 ---',
    tail,
    '…[附件内容过长已截断，已生成文件摘要]',
  ].join('\n');
  return { text, truncated: true };
}

const APPROVAL_REVIEW_PROMPT = `你是 Loom 的审批风险审阅器。根据工具名、命令/参数与策略原因判断该操作是否可以自动批准。
只输出合法 JSON：{"decision":"approve|ask|deny","reason":"一句话理由"}
- 只读/低风险、可撤销、范围明确的操作可以 approve；
- 破坏性高、涉及删除/推送/系统配置/敏感数据或范围不清的操作返回 ask（交用户确认）或 deny；
- 不确定时返回 ask，不要臆测。`;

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
  let currentSettings: EffectiveSettings = effectiveSettings;
  let currentAccessMode: AccessMode = effectiveSettings.accessMode;
  let onSettingsChanged: (effective: EffectiveSettings) => void = () => undefined;
  const settingsService = new SettingsService(
    new FileSettingsRepository(settingsPath),
    process.env,
    (effective) => {
      currentAccessMode = effective.accessMode;
      currentSettings = effective;
      onSettingsChanged(effective);
    },
  );
  const builtProvider = options.provider
    ? {
        provider: options.provider,
        status: options.provider.getStatus?.() ?? healthyStatus(options.provider.name),
      }
    : buildProvider(effectiveSettings);
  let provider = builtProvider.provider;
  let providerStatus: ProviderStatus = builtProvider.status;

  interface DerivedSettingsServices {
    summaryModel: string;
    roleModels: ReturnType<typeof resolveRoleModels>;
    criticRunner: ReturnType<typeof createCriticRunner> | undefined;
    reviewApproval: ApprovalReviewer | undefined;
    summarizer: StructuredSummarizer | undefined;
    searchOptions: Omit<SearchStackOptions, 'workspaceRoot'>;
    searchSignature: string;
  }

  /** 根据有效设置派生摘要/审阅/审批与检索服务；设置热更新时重新调用。 */
  const createDerivedServices = (effective: EffectiveSettings): DerivedSettingsServices => {
    const summaryKey = effective.summaryApiKey;
    const summaryModel = effective.summaryModel;
    const summaryBaseUrl = effective.summaryBaseUrl;
    const roleModels = resolveRoleModels({
      executorModel: effective.modelName,
      summaryModel,
      rerankModel: effective.rerankModel,
      ...(effective.classifierModel?.trim() ? { classifierModel: effective.classifierModel.trim() } : {}),
      ...(effective.criticModel?.trim() ? { criticModel: effective.criticModel.trim() } : {}),
      ...(effective.explorerModel?.trim() ? { explorerModel: effective.explorerModel.trim() } : {}),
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
            throw err;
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
      effective.embeddingBaseUrl && effective.embeddingApiKey
        ? new OpenAiEmbeddingProvider({
            apiKey: effective.embeddingApiKey,
            model: effective.embeddingModel,
            baseUrl: effective.embeddingBaseUrl,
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
      rerankModel: effective.rerankModel,
      ...(embeddingProvider ? { embeddingProvider } : {}),
      onRerankError: (err: unknown) =>
        console.error('[ui][rerank] 调用失败，保留启发式排序:', err instanceof Error ? err.message : err),
    };
    const searchSignature = JSON.stringify({
      indexDir: searchOptions.indexDir ?? '',
      rerankModel: searchOptions.rerankModel,
      reranker: searchOptions.completionClient ? roleModels.reranker : null,
      summaryBaseUrl: searchOptions.completionClient ? summaryBaseUrl : '',
      embeddingBaseUrl: effective.embeddingBaseUrl,
      embeddingModel: effective.embeddingModel,
      embeddingKey: effective.embeddingApiKey ? 'set' : null,
    });
    return {
      summaryModel,
      roleModels,
      criticRunner,
      reviewApproval,
      summarizer,
      searchOptions,
      searchSignature,
    };
  };

  const initialDerived = createDerivedServices(effectiveSettings);
  let summaryModel = initialDerived.summaryModel;
  let roleModels = initialDerived.roleModels;
  let criticRunner = initialDerived.criticRunner;
  let reviewApproval = initialDerived.reviewApproval;
  let summarizer = initialDerived.summarizer;
  let searchOptions = initialDerived.searchOptions;
  let currentSearchSignature = initialDerived.searchSignature;

  /** F-20 按智能体/角色模型路由：按请求模型名返回对应 Provider（默认复用当前主 Provider）。 */
  const providerForModel = (modelName?: string): ModelProvider => {
    const baseModel = currentSettings.modelName;
    const requested = modelName?.trim() || baseModel;
    if (requested === baseModel) return provider;
    if (options.providerFactory) return options.providerFactory(requested);
    if (options.provider) return options.provider;
    if (currentSettings.provider !== 'openai' || !currentSettings.modelApiKey) return provider;
    return createModelProvider({
      apiKey: currentSettings.modelApiKey,
      model: requested,
      baseUrl: currentSettings.modelBaseUrl,
      vendor: currentSettings.modelVendor,
    });
  };

  const pendingApprovals = new Map<string, (value: ApprovalResult) => void>();
  const pendingApprovalOwners = new Map<string, string>();
  const pendingQuestions = new Map<string, (value: string | null) => void>();
  const pendingQuestionOwners = new Map<string, string>();
  /** 各会话当前任务的中断控制器（支持多会话并发运行与按会话停止）。 */
  const runningControllers = new Map<string, AbortController>();

  const createApprovalHandler =
    (ownerSessionId: string): ApprovalHandler =>
    (request) =>
      new Promise<ApprovalResult>((resolve) => {
        let settled = false;
        const finish = (value: ApprovalResult): void => {
          if (settled) return;
          settled = true;
          pendingApprovals.delete(request.callId);
          pendingApprovalOwners.delete(request.callId);
          clearTimeout(timer);
          resolve(value);
        };
        const timeoutMs =
          currentSettings.approvalTimeoutMs >= 1000 ? currentSettings.approvalTimeoutMs : 120_000;
        const timer = setTimeout(() => finish({ approved: false }), timeoutMs);
        timer.unref();
        pendingApprovals.set(request.callId, finish);
        pendingApprovalOwners.set(request.callId, ownerSessionId);
        const controller = runningControllers.get(ownerSessionId);
        if (controller) {
          const onAbort = (): void => finish({ approved: false });
          if (controller.signal.aborted) onAbort();
          else controller.signal.addEventListener('abort', onAbort, { once: true });
        }
      });

  const createAskUserHandler =
    (ownerSessionId: string): AskUserHandler =>
    (request) =>
      new Promise<string | null>((resolve) => {
        let settled = false;
        const finish = (value: string | null): void => {
          if (settled) return;
          settled = true;
          pendingQuestions.delete(request.callId);
          pendingQuestionOwners.delete(request.callId);
          clearTimeout(timer);
          resolve(value);
        };
        const timer = setTimeout(() => finish(null), 300_000);
        timer.unref();
        pendingQuestions.set(request.callId, finish);
        pendingQuestionOwners.set(request.callId, ownerSessionId);
        const controller = runningControllers.get(ownerSessionId);
        if (controller) {
          const onAbort = (): void => finish(null);
          if (controller.signal.aborted) onAbort();
          else controller.signal.addEventListener('abort', onAbort, { once: true });
        }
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
  const attachmentStore = new FileAttachmentStore(
    options.attachmentsDir ??
      process.env.LOOM_ATTACHMENTS_DIR ??
      path.join(sessionsDir, 'attachments'),
  );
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
        ...(currentSettings.terminalShell
          ? { shell: { file: currentSettings.terminalShell, args: [] } }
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

  interface SessionRuntimeEntry {
    meta: SessionMeta;
    runtime: AgentRuntime;
    unsubscribe: () => void;
    running: boolean;
    taskId?: string;
    /** F-09：任务运行期间保存设置时延后到回合结束应用。 */
    pendingHotSettings?: boolean;
  }
  /** 每个会话独立的运行时；非当前会话的运行时可继续在后台执行任务（任务并发）。 */
  const sessionRuntimes = new Map<string, SessionRuntimeEntry>();
  let activeMeta: SessionMeta | undefined;
  let sessionId = '';
  /** 旧检索栈在仍有运行中任务使用时不立即关闭，待全部任务结束后释放。 */
  const retiredSearchStacks: Array<WorkspaceScope['searchStack']> = [];

  const applyRuntimeHotSettings = (
    entry: SessionRuntimeEntry,
    effective: EffectiveSettings,
    includeCodeIndex: boolean,
  ): void => {
    entry.runtime.setProvider(provider);
    entry.runtime.setSummarizer(summarizer);
    entry.runtime.setSubagentProvider(providerForModel(roleModels.explorer));
    entry.runtime.setSubagentLimits({
      maxConcurrent: effective.subagentMaxConcurrent,
      maxSteps: effective.subagentMaxSteps,
    });
    if (includeCodeIndex && scope) {
      const stack = scope.searchStack;
      entry.runtime.setCodeIndex(
        new CodeIndex(entry.runtime.sandbox.workspace, {
          ...(stack.searchReranker ? { reranker: stack.searchReranker } : {}),
          embeddingProvider: stack.embeddingProvider,
          vectorStore: stack.vectorStore,
        }),
      );
    }
    // 配置变更后主动探活 MCP（失败不影响已保存设置，状态在界面展示）。
    void entry.runtime.ensureMcpServers(effective.mcpServers).catch((err) => {
      console.error('[ui][settings] MCP 重连失败:', err instanceof Error ? err.message : String(err));
    });
  };

  /** 重建当前工作区检索栈；运行中会话延后切换，旧栈待空闲后释放。 */
  const rebuildSearchStack = (): void => {
    if (!scope) return;
    try {
      const nextStack = createSearchStack({ workspaceRoot: scope.root, ...searchOptions });
      const previousStack = scope.searchStack;
      scope.searchStack = nextStack;
      let hasRunning = false;
      for (const entry of sessionRuntimes.values()) {
        if (entry.running) {
          entry.pendingHotSettings = true;
          hasRunning = true;
          continue;
        }
        entry.runtime.setCodeIndex(
          new CodeIndex(entry.runtime.sandbox.workspace, {
            ...(nextStack.searchReranker ? { reranker: nextStack.searchReranker } : {}),
            embeddingProvider: nextStack.embeddingProvider,
            vectorStore: nextStack.vectorStore,
          }),
        );
      }
      if (hasRunning) retiredSearchStacks.push(previousStack);
      else previousStack.vectorStore.close?.();
    } catch (err) {
      console.error('[ui][settings] 重建检索栈失败，保留旧检索栈:', err instanceof Error ? err.message : String(err));
    }
  };

  // F-09 设置热更新：重建 Provider、摘要/审阅/审批与检索栈；运行中任务延后到回合结束生效。
  onSettingsChanged = (effective: EffectiveSettings): void => {
    if (!options.provider) {
      try {
        const rebuilt = buildProvider(effective);
        provider = rebuilt.provider;
        providerStatus = rebuilt.status;
      } catch (err) {
        console.error('[ui][settings] 重建模型 Provider 失败:', err instanceof Error ? err.message : String(err));
      }
    }
    const derived = createDerivedServices(effective);
    summaryModel = derived.summaryModel;
    roleModels = derived.roleModels;
    criticRunner = derived.criticRunner;
    reviewApproval = derived.reviewApproval;
    summarizer = derived.summarizer;
    const searchChanged = derived.searchSignature !== currentSearchSignature;
    searchOptions = derived.searchOptions;
    currentSearchSignature = derived.searchSignature;
    if (scope && ownsTerminals && scope.terminals instanceof TerminalManager) {
      scope.terminals.setShell(
        effective.terminalShell ? { file: effective.terminalShell, args: [] } : undefined,
      );
    }
    if (searchChanged) rebuildSearchStack();
    for (const entry of sessionRuntimes.values()) {
      if (entry.running) {
        entry.pendingHotSettings = true;
        continue;
      }
      applyRuntimeHotSettings(entry, effective, false);
    }
  };

  const requireScope = (): WorkspaceScope => {
    if (!scope) throw new Error('尚未选择工程目录');
    return scope;
  };
  const requireRuntime = (): AgentRuntime => {
    const entry = sessionRuntimes.get(sessionId);
    if (!entry) throw new Error('尚未选择工程目录');
    return entry.runtime;
  };

  let switchingSession = false;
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
    const seq = (event as { seq?: unknown })?.seq;
    const idLine = typeof seq === 'number' && seq > 0 ? `id: ${seq}\n` : '';
    const payload = `${idLine}data: ${JSON.stringify(event)}\n\n`;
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
      subagentProvider: providerForModel(roleModels.explorer),
      sessionId: sid,
      approval: createApprovalHandler(sid),
      askUser: createAskUserHandler(sid),
      checkpointDir,
      eventLogPath: sessions.eventsPathFor(sid),
      auditLogPath: auditLogPathFor(sid),
      traceLogPath: path.join(sessionsDir, 'traces', `${sid}.jsonl`),
      promptVersion: selectPromptVersion(sid),
      ...(sandboxTier ? { sandboxTier } : {}),
      ...(currentSettings.mcpServers.length > 0 ? { mcpServers: currentSettings.mcpServers } : {}),
      ...(toQuotaLimits(currentSettings) ? { quota: toQuotaLimits(currentSettings) } : {}),
      subagentMaxConcurrent: currentSettings.subagentMaxConcurrent,
      subagentMaxSteps: currentSettings.subagentMaxSteps,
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

  const bindRuntime = (rt: AgentRuntime, entry: SessionRuntimeEntry): (() => void) =>
    rt.bus.subscribe((event) => {
      if (event.type === 'provider.status') {
        providerStatus = (event.data as ProviderStatus) ?? providerStatus;
      }
      broadcastEvent(event);
      handleSessionEvent(entry.meta, event as { type: string; data?: Record<string, unknown> });
    });

  const registerSessionRuntime = async (meta: SessionMeta): Promise<SessionRuntimeEntry> => {
    const existing = sessionRuntimes.get(meta.id);
    if (existing) {
      existing.meta = meta;
      return existing;
    }
    const rt = await buildRuntime(meta.id);
    const entry: SessionRuntimeEntry = {
      meta,
      runtime: rt,
      unsubscribe: () => undefined,
      running: false,
    };
    entry.unsubscribe = bindRuntime(rt, entry);
    sessionRuntimes.set(meta.id, entry);
    return entry;
  };

  const disposeSessionRuntime = async (id: string): Promise<void> => {
    const entry = sessionRuntimes.get(id);
    if (!entry) return;
    sessionRuntimes.delete(id);
    runningControllers.get(id)?.abort();
    runningControllers.delete(id);
    entry.unsubscribe();
    try {
      await entry.runtime.close();
    } catch (err) {
      console.error('[ui][sessions] 关闭会话运行时失败:', err instanceof Error ? err.message : String(err));
    }
  };

  const isSessionBusy = (id: string): boolean => sessionRuntimes.get(id)?.running === true;
  const hasRunningTasks = (): boolean => [...sessionRuntimes.values()].some((entry) => entry.running);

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
    await registerSessionRuntime(activeMeta);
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
    const existing = sessionRuntimes.get(target.id);
    if (existing) existing.meta = target;
    else await registerSessionRuntime(target);
    sessionId = target.id;
    activeMeta = target;
  };

  const switchWorkspace = async (target: string): Promise<UiStateSnapshot> => {
    const nextRoot = await resolveWorkspaceTarget(target, fsRoots);
    if (scope && nextRoot === scope.root) return snapshot();
    if (hasRunningTasks()) throw new Error('当前有任务在运行，请等待完成后再切换工作区');
    if (switchingSession) throw new Error('会话切换中，请稍候');
    switchingSession = true;
    const previousScope = scope;
    const previousMeta = activeMeta;
    const previousSessionId = sessionId;
    const previousRuntimeIds = [...sessionRuntimes.keys()];
    let nextScope: WorkspaceScope | undefined;
    let nextEntryId: string | undefined;
    try {
      await flushMetaSaves();
      nextScope = await createWorkspaceScope(nextRoot);
      scope = nextScope;
      const candidates = await sessions.list(nextRoot);
      const meta = candidates.length > 0 ? candidates[0]! : await sessions.create({ workspaceRoot: nextRoot });
      const entry = await registerSessionRuntime(meta);
      nextEntryId = entry.meta.id;
      for (const oldId of previousRuntimeIds) await disposeSessionRuntime(oldId);
      sessionId = meta.id;
      activeMeta = entry.meta;
      initialSessionId = meta.id;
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
      if (nextEntryId && !previousRuntimeIds.includes(nextEntryId)) {
        await disposeSessionRuntime(nextEntryId);
      }
      scope = previousScope;
      sessionId = previousSessionId;
      activeMeta = previousMeta;
      if (previousMeta && !sessionRuntimes.has(previousMeta.id)) {
        try {
          await registerSessionRuntime(previousMeta);
        } catch {
          // 恢复旧运行时失败时保持未选择会话状态，由用户重试。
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
    busy: isSessionBusy(meta.id),
  });

  const snapshot = (): UiStateSnapshot => {
    const activeEntry = sessionRuntimes.get(sessionId);
    if (!scope || !activeEntry || !activeMeta) {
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
        busy: false,
        canResume: false,
        vision: false,
        events: [],
      };
    }
    const activeRuntime = activeEntry.runtime;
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
      sandbox: activeRuntime.sandbox.tier,
      search: {
        vector: scope.searchStack.vectorLabel,
        rerank: scope.searchStack.rerankLabel ?? null,
        embedding: scope.searchStack.embeddingProvider.name,
      },
      summaryModel: summarizer ? summaryModel : null,
      state: activeRuntime.currentState,
      todo: activeRuntime.todos,
      busy: activeEntry.running,
      canResume: activeRuntime.hasResumableSession(),
      vision: provider.capabilities?.vision === true,
      events: activeRuntime.events,
    };
  };

  const tasks = new Map<string, TaskStatusDto>();
  const rememberTask = (task: TaskStatusDto): void => {
    tasks.set(task.id, task);
    while (tasks.size > 60) {
      const removable = [...tasks.values()].find((item) => item.status !== 'running');
      if (!removable) break;
      tasks.delete(removable.id);
    }
  };
  const createTaskRecord = (sid: string): TaskStatusDto => {
    const task: TaskStatusDto = {
      id: `task-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      sessionId: sid,
      status: 'running',
      startedAt: Date.now(),
    };
    rememberTask(task);
    return task;
  };
  const markTaskDone = (task: TaskStatusDto, outcome: string): void => {
    task.status = outcome as TaskStatusDto['status'];
    task.outcome = outcome;
    task.finishedAt = Date.now();
    task.durationMs = task.finishedAt - task.startedAt;
  };
  const markTaskFailed = (task: TaskStatusDto, message: string): void => {
    task.status = 'error';
    task.error = message;
    task.finishedAt = Date.now();
    task.durationMs = task.finishedAt - task.startedAt;
  };

  const startTask = (
    promptRaw: string,
    agentIdRaw?: unknown,
    structuredRaw?: { blocks?: unknown; segments?: unknown },
  ): LaunchedTask => {
    const currentScope = requireScope();
    const sid = sessionId;
    const entry = sessionRuntimes.get(sid);
    if (!entry || !activeMeta) throw new Error('尚未选择工程目录');
    if (entry.running) throw new Error('当前会话已有任务在运行');
    const activeRuntime = entry.runtime;
    const workspaceRoot = currentScope.root;
    const structured = structuredRaw
      ? parseStructuredInput({ blocks: structuredRaw.blocks, segments: structuredRaw.segments })
      : null;
    const prompt = structured ? serializeSegments(structured.segments) : promptRaw.trim();
    if (prompt.trim().length === 0) throw new Error('prompt 不能为空');
    const liveSettings = currentSettings;
    const agents =
      Array.isArray(liveSettings.agents) && liveSettings.agents.length > 0
        ? liveSettings.agents
        : DEFAULT_AGENTS;
    const requestedAgentId = typeof agentIdRaw === 'string' ? agentIdRaw.trim() : '';
    const agent =
      agents.find((item) => item.id === requestedAgentId) ??
      agents.find((item) => item.id === (liveSettings.defaultAgent ?? '')) ??
      agents[0];
    const task = createTaskRecord(sid);
    entry.running = true;
    entry.taskId = task.id;
    const controller = new AbortController();
    runningControllers.set(sid, controller);
    const completion = (async (): Promise<RunTaskResult> => {
      try {
        const notices: ContextNotice[] = [];
        const markers = extractBlockMarkers(structured ? structured.displayText : prompt);
        const blocks: UserBlock[] = structured ? structured.blocks : parseUserBlocks(prompt);
        const skillNames = structured
          ? [...new Set(structured.blocks.filter((block) => block.kind === 'skill').map((block) => block.value))]
          : markers.skills;
        const mcpNames = structured
          ? [...new Set(structured.blocks.filter((block) => block.kind === 'mcp').map((block) => block.value))]
          : markers.mcp;
        const fileNames = structured
          ? [...new Set(structured.blocks.filter((block) => block.kind === 'file').map((block) => block.value))]
          : [];
        const displayText = structured ? structured.displayText : markers.text;
        // 先落盘用户消息（保留原始输入与结构化块），保证消息列表不丢失。
        // F-20 动态切换模型：按当前所选智能体的模型覆盖路由（下一次任务生效）。
        activeRuntime.setProvider(providerForModel(agent?.model));
        const effectiveModelName = agent?.model?.trim() || liveSettings.modelName;
        activeRuntime.bus.append(sid, 'user.message', {
          text: prompt,
          displayText,
          ...(agent ? { agentId: agent.id, agentName: agent.name } : {}),
          model: effectiveModelName,
          ...(blocks.length > 0 ? { blocks } : {}),
        });
        // 设置热更新：MCP、Web 搜索与配额在下一条消息生效，不打断正在运行的其他会话任务。
        activeRuntime.configureWebSearch({
          enabled: liveSettings.webSearchEnabled,
          endpoint: liveSettings.webSearchEndpoint,
          allowlist: liveSettings.fetchAllowlist,
        });
        activeRuntime.setQuota(toQuotaLimits(liveSettings));
        activeRuntime.setSubagentLimits({
          maxConcurrent: liveSettings.subagentMaxConcurrent,
          maxSteps: liveSettings.subagentMaxSteps,
        });
        await activeRuntime.ensureMcpServers(liveSettings.mcpServers);
        for (const name of skillNames) {
          try {
            const skill = await readSkill(workspaceRoot, name);
            activeRuntime.bus.append(sid, 'skill.loaded', {
              name: skill.info.name,
              ok: true,
              description: skill.info.description,
              chars: skill.content.length,
            });
          } catch (err) {
            activeRuntime.bus.append(sid, 'skill.loaded', {
              name,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        const mcpCatalog = listMcpServers(liveSettings);
        const mcpStatuses = activeRuntime.getMcpStatuses();
        for (const name of mcpNames) {
          const server = mcpCatalog.find((item) => item.name === name);
          if (!server) {
            activeRuntime.bus.append(sid, 'mcp.selected', { name, ok: false, error: '未配置该 MCP 服务器' });
            continue;
          }
          const status = mcpStatuses.find((item) => item.name === name);
          if (!status || !status.connected) {
            activeRuntime.bus.append(sid, 'mcp.selected', {
              name,
              transport: server.transport,
              ok: false,
              error: status?.error ?? 'MCP 服务器尚未连接',
            });
            continue;
          }
          activeRuntime.bus.append(sid, 'mcp.selected', {
            name,
            transport: server.transport,
            ok: true,
            ...(status ? { tools: status.tools } : {}),
          });
        }
        const composedPrompt = structured
          ? await composePromptWithSegments(structured.segments, {
              workspaceRoot,
              settings: liveSettings,
              notices,
            })
          : await composePromptWithBlocks(prompt, {
              workspaceRoot,
              settings: liveSettings,
              notices,
            });
        // 加载图片附件：仅当模型具备 vision 能力时随消息发送，否则降级为文字说明。
        const imageBlocks = structured
          ? structured.blocks.filter((block) => block.kind === 'image')
          : [];
        const modelImages: ModelImagePart[] = [];
        const imageNames: string[] = [];
        for (const block of imageBlocks) {
          try {
            const attachment = await attachmentStore.read(block.value);
            modelImages.push({
              mimeType: attachment.info.mimeType,
              dataBase64: attachment.data.toString('base64'),
            });
            imageNames.push(attachment.info.name ?? block.label ?? block.value);
          } catch {
            // 附件不存在时跳过图片发送，消息块记录保留用于排查。
            notices.push({
              kind: 'missing',
              label: `图片 · ${block.label ?? block.value}`,
              detail: '附件不存在或已损坏，已跳过发送',
            });
          }
        }
        const supportsVision = activeRuntime.provider.capabilities?.vision === true;
        let attachmentNote = '';
        if (modelImages.length > 0) {
          const names = imageNames.join('、') || '未命名';
          attachmentNote = supportsVision
            ? `\n\n[图片附件] 随本条消息附带了 ${modelImages.length} 张图片（${names}）。`
            : `\n\n[图片附件] 用户附带了 ${modelImages.length} 张图片（${names}），但当前模型不支持图像输入；请在回复中说明无法直接查看图片，并建议用户用文字描述或切换到支持视觉的模型。`;
        }
        // F-18 文本文件附件：读取正文并按预算注入（以不可信来源包裹，超长截断并提示）。
        const attachmentBlocks = structured
          ? structured.blocks.filter((block) => block.kind === 'attachment')
          : [];
        let attachmentContent = '';
        let attachmentBudget = MAX_TASK_ATTACHMENT_CHARS;
        for (const block of attachmentBlocks) {
          try {
            const attachment = await attachmentStore.read(block.value);
            if (attachment.info.kind !== 'file') {
              notices.push({
                kind: 'missing',
                label: `附件 · ${block.label ?? block.value}`,
                detail: '附件不是文本文件，已跳过注入',
              });
              continue;
            }
            const displayName = attachment.info.name ?? block.label ?? block.value;
            const rawAttachmentText = attachment.data.toString('utf8');
            const originalChars = rawAttachmentText.length;
            const summarized = summarizeAttachmentText(displayName, rawAttachmentText, {
              maxChars: MAX_SINGLE_TASK_ATTACHMENT_CHARS,
              longContext: activeRuntime.provider.capabilities?.longContext !== false,
            });
            let text = summarized.text;
            if (text.length > attachmentBudget) {
              text = `${text.slice(0, Math.max(0, attachmentBudget))}\n…[附件注入总预算已截断]`;
            }
            attachmentBudget = Math.max(0, attachmentBudget - text.length);
            if (summarized.truncated || text.length < originalChars) {
              notices.push({
                kind: 'truncated',
                label: `附件 · ${displayName}`,
                detail: `原 ${originalChars} 字符，已${summarized.truncated ? '生成文件摘要并' : ''}注入约 ${text.length} 字符`,
              });
            }
            const safeName = displayName.replace(/["<>\r\n]/g, '_');
            attachmentContent += `\n\n<attachment name="${safeName}">\n${wrapUntrusted(
              `attachment:${safeName}`,
              text,
            )}\n</attachment>`;
          } catch {
            notices.push({
              kind: 'missing',
              label: `附件 · ${block.label ?? block.value}`,
              detail: '附件不存在或已损坏，已跳过注入',
            });
          }
        }
        // 仅当所选智能体配置了附加指令时才前置附加；默认开发模式为空，不做任何额外处理。
        const instruction = agent?.instruction.trim() ?? '';
        const effectivePrompt =
          (instruction.length > 0 ? `${instruction}\n\n${composedPrompt}` : composedPrompt) +
          attachmentNote +
          attachmentContent;
        const classification = classifyTaskIntent(effectivePrompt);
        activeRuntime.bus.append(sid, 'task.classified', classification);
        const references = await resolvePromptReferences(
          structured ? structured.displayText : markers.text,
          {
            workspace: activeRuntime.sandbox.workspace,
            searchSymbol: (query) => activeRuntime.codeIndex.search(query, { limit: 5 }),
            git: {
              status: () => readGitStatus(workspaceRoot),
              diff: (relPath, opts) =>
                readGitDiff(workspaceRoot, relPath, activeRuntime.sandbox.workspace, { staged: opts.staged }),
            },
            onNotice: (notice) => notices.push(notice),
          },
          fileNames,
        );
        const seenNotices = new Set<string>();
        const uniqueNotices = notices.filter((item) => {
          const key = `${item.kind}:${item.label}:${item.detail}`;
          if (seenNotices.has(key)) return false;
          seenNotices.add(key);
          return true;
        });
        if (uniqueNotices.length > 0) {
          activeRuntime.bus.append(sid, 'context.notice', { items: uniqueNotices });
        }
        const result = await activeRuntime.runTask(effectivePrompt, {
          signal: controller.signal,
          retrieval: classification.needsRetrieval,
          ...(references.length > 0 ? { references } : {}),
          ...(supportsVision && modelImages.length > 0 ? { images: modelImages } : {}),
        });
        await flushMetaSaves();
        markTaskDone(task, result.outcome);
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        markTaskFailed(task, message);
        activeRuntime.bus.append(sid, 'error', {
          code: 'TASK_START_FAILED',
          message,
          retryable: false,
        });
        activeRuntime.bus.append(sid, 'turn.finished', {
          usage: { inputTokens: 0, outputTokens: 0 },
          durationMs: task.durationMs ?? 0,
          outcome: 'error',
        });
        throw err;
      } finally {
        entry.running = false;
        entry.taskId = undefined;
        if (runningControllers.get(sid) === controller) runningControllers.delete(sid);
        if (entry.pendingHotSettings) {
          entry.pendingHotSettings = false;
          applyRuntimeHotSettings(entry, currentSettings, true);
        }
        if (!hasRunningTasks() && retiredSearchStacks.length > 0) {
          for (const retired of retiredSearchStacks.splice(0)) retired.vectorStore.close?.();
        }
      }
    })();
    completion.catch(() => undefined);
    return { taskId: task.id, sessionId: sid, completion };
  };

  const resumeTask = (): LaunchedTask => {
    const sid = sessionId;
    const entry = sessionRuntimes.get(sid);
    if (!entry) throw new Error('尚未选择工程目录');
    if (entry.running) throw new Error('当前会话已有任务在运行');
    const task = createTaskRecord(sid);
    entry.running = true;
    entry.taskId = task.id;
    const controller = new AbortController();
    runningControllers.set(sid, controller);
    const completion = (async (): Promise<RunTaskResult> => {
      try {
        const result = await entry.runtime.resumeTask({ signal: controller.signal });
        await flushMetaSaves();
        markTaskDone(task, result.outcome);
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        markTaskFailed(task, message);
        entry.runtime.bus.append(sid, 'error', {
          code: 'TASK_START_FAILED',
          message,
          retryable: false,
        });
        entry.runtime.bus.append(sid, 'turn.finished', {
          usage: { inputTokens: 0, outputTokens: 0 },
          durationMs: task.durationMs ?? 0,
          outcome: 'error',
        });
        throw err;
      } finally {
        entry.running = false;
        entry.taskId = undefined;
        if (runningControllers.get(sid) === controller) runningControllers.delete(sid);
        if (entry.pendingHotSettings) {
          entry.pendingHotSettings = false;
          applyRuntimeHotSettings(entry, currentSettings, true);
        }
        if (!hasRunningTasks() && retiredSearchStacks.length > 0) {
          for (const retired of retiredSearchStacks.splice(0)) retired.vectorStore.close?.();
        }
      }
    })();
    completion.catch(() => undefined);
    return { taskId: task.id, sessionId: sid, completion };
  };

  const stopTask = (targetSessionId?: string): void => {
    const sid = targetSessionId && targetSessionId.trim().length > 0 ? targetSessionId.trim() : sessionId;
    runningControllers.get(sid)?.abort();
    for (const [callId, owner] of [...pendingApprovalOwners.entries()]) {
      if (owner !== sid) continue;
      pendingApprovals.get(callId)?.({ approved: false });
    }
    for (const [callId, owner] of [...pendingQuestionOwners.entries()]) {
      if (owner !== sid) continue;
      pendingQuestions.get(callId)?.(null);
    }
  };

  /** 截断会话事件并重建运行时（用于编辑重发/重新生成/重试失败回合）。 */
  const rebuildSessionFromEvents = async (
    sid: string,
    keptEvents: AnyLoomEvent[],
    meta: SessionMeta,
  ): Promise<void> => {
    await disposeSessionRuntime(sid);
    checkpoints.remove(sid);
    await sessions.rewriteEvents(sid, keptEvents);
    meta.updatedAt = Date.now();
    queueMetaSave(meta);
    await flushMetaSaves();
    await registerSessionRuntime(meta);
    sessionId = sid;
    activeMeta = meta;
  };

  const resubmitFromUserEvent = async (
    seq: number | undefined,
    newText: string | undefined,
    agentIdRaw: string | undefined,
  ): Promise<LaunchedTask> => {
    if (switchingSession) throw new Error('会话切换中，请稍候');
    if (!activeMeta) throw new Error('尚未选择工程目录');
    const sid = sessionId;
    if (isSessionBusy(sid)) throw new Error('当前会话已有任务在运行');
    await flushMetaSaves();
    const events = await sessions.readEvents(sid);
    const userEvents = events.filter((event) => event.type === 'user.message');
    const target =
      seq === undefined
        ? userEvents.at(-1)
        : userEvents.find((event) => event.seq === seq);
    if (!target) {
      throw new Error(seq === undefined ? '没有可重新发送的用户消息' : '未找到目标用户消息');
    }
    const data = target.data as { text?: string; agentId?: string };
    const text =
      typeof newText === 'string' && newText.trim().length > 0
        ? newText.trim()
        : String(data.text ?? '').trim();
    if (text.length === 0) throw new Error('prompt 不能为空');
    const kept = events.filter((event) => event.seq < target.seq);
    await rebuildSessionFromEvents(sid, kept, activeMeta);
    const agentId =
      typeof agentIdRaw === 'string' && agentIdRaw.trim().length > 0
        ? agentIdRaw.trim()
        : data.agentId;
    return startTask(text, agentId);
  };

  const retryLastFailedTurn = async (): Promise<LaunchedTask> => {
    if (!activeMeta) throw new Error('尚未选择工程目录');
    const events = await sessions.readEvents(sessionId);
    const lastTurn = [...events].reverse().find((event) => event.type === 'turn.finished');
    if (lastTurn) {
      const outcome = (lastTurn.data as { outcome?: string }).outcome;
      if (outcome === 'completed') throw new Error('最近回合已成功完成，无需重试');
    }
    return resubmitFromUserEvent(undefined, undefined, undefined);
  };

  const forkCurrentSession = async (options: {
    fromSeq?: number;
    title?: string;
  }): Promise<{ session: SessionSummaryDto; state: UiStateSnapshot }> => {
    if (switchingSession) throw new Error('会话切换中，请稍候');
    if (!activeMeta || !scope) throw new Error('尚未选择工程目录');
    if (hasRunningTasks()) throw new Error('当前有任务在运行，请等待完成后再分支会话');
    await flushMetaSaves();
    const sourceEvents = await sessions.readEvents(sessionId);
    let copiedEvents = sourceEvents;
    if (options.fromSeq !== undefined) {
      if (!Number.isFinite(options.fromSeq)) throw new Error('fromSeq 无效');
      copiedEvents = sourceEvents.filter((event) => event.seq <= options.fromSeq!);
      if (copiedEvents.length === 0) throw new Error('fromSeq 无效');
    }
    let title: string;
    if (typeof options.title === 'string' && options.title.trim().length > 0) {
      title = validateSessionTitle(options.title);
    } else {
      const base = `${activeMeta.title}（分支）`;
      title = validateSessionTitle(base.length > 80 ? `${base.slice(0, 79)}…` : base);
    }
    const created = await sessions.create({ workspaceRoot: scope.root, title });
    await sessions.rewriteEvents(created.id, copiedEvents);
    const meta = (await sessions.get(created.id, { warn: false })) ?? created;
    await activateSession(meta);
    return { session: sessionSummary(meta), state: snapshot() };
  };

  const mergeMcpServers = () => {
    const base = listMcpServers(currentSettings);
    const statuses = sessionRuntimes.get(sessionId)?.runtime.getMcpStatuses() ?? [];
    if (statuses.length === 0) return base;
    return base.map((server) => {
      const status = statuses.find((item) => item.name === server.name);
      if (!status) return server;
      return {
        ...server,
        connected: status.connected,
        tools: status.tools,
        ...(status.state ? { state: status.state } : {}),
        ...(status.error ? { error: status.error } : {}),
      };
    });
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
    saveAttachment: (input) => attachmentStore.save(input),
    readAttachment: (id) => attachmentStore.read(id),
    getModelCapabilities: (requestedModel?: string) => {
      const model = requestedModel?.trim() || currentSettings.modelName;
      const protocol: 'openai' | 'anthropic' =
        currentSettings.modelVendor === 'anthropic' ? 'anthropic' : 'openai';
      const capabilities = resolveModelCapabilities(model, protocol);
      return {
        model,
        protocol,
        capabilities,
        degradations: describeCapabilityDegradations(capabilities),
      };
    },
    listMcpServers: () => mergeMcpServers(),
    probeMcpServers: async () => {
      const entry = sessionRuntimes.get(sessionId);
      if (entry) {
        try {
          await entry.runtime.probeMcpServers();
        } catch (err) {
          console.error('[ui][mcp] 探活失败:', err instanceof Error ? err.message : String(err));
        }
      }
      return mergeMcpServers();
    },
    listWorkspaceFiles: async (limit = 2000) => {
      const runtime = requireRuntime();
      const capped = Math.max(1, Math.min(5000, Math.floor(limit)));
      const files: string[] = [];
      for await (const rel of runtime.sandbox.workspace.walkFiles('')) {
        files.push(rel);
        if (files.length >= capped) break;
      }
      return files.sort((a, b) => a.localeCompare(b));
    },
    listWorkspaceSymbols: async (limit = 500) => {
      const capped = Math.max(1, Math.min(1000, Math.floor(limit)));
      return requireRuntime().codeIndex.listSymbols(capped);
    },
    createEntry: (input, kind) => createEntry(requireScope().root, input, kind),
    renameEntry: (input, newName) => renameEntry(requireScope().root, input, newName),
    deleteEntry: (input) => deleteEntry(requireScope().root, input),
    revealEntry: (input) => revealEntry(requireScope().root, input),
    revealWorkspaceRoot: () => revealWorkspaceRoot(requireScope().root),
    isBusy: () => isSessionBusy(sessionId),
    isSessionBusy,
    hasRunningTasks,
    disposeSessionRuntime,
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
    startTask: (prompt, agentId, structured) => startTask(prompt, agentId, structured),
    resumeTask: () => resumeTask(),
    editAndResend: (input) => resubmitFromUserEvent(input.seq, input.text, input.agentId),
    regenerateLast: () => resubmitFromUserEvent(undefined, undefined, undefined),
    retryFailedTurn: () => retryLastFailedTurn(),
    forkSession: (input) => forkCurrentSession(input),
    stopTask: (target) => stopTask(target),
    listTasks: () => [...tasks.values()].sort((a, b) => b.startedAt - a.startedAt),
    startWorkflow: (input: RunWorkflowInput) => {
      const rt = requireRuntime();
      const runId =
        input.runId?.trim() || `wf-ui-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
      const completion: Promise<WorkflowToolResult> = rt
        .runWorkflow({ ...input, runId })
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          return { ok: false, summary: `工作流执行失败：${message}`, runId, error: message };
        });
      return { runId, completion };
    },
    controlWorkflow: (input) => requireRuntime().controlWorkflow(input),
    listWorkflows: () => requireRuntime().listWorkflows(),
    getWorkflowRun: (runId) => requireRuntime().getWorkflowRun(runId),
    compactContext: async () => {
      const sid = sessionId;
      const entry = sessionRuntimes.get(sid);
      if (!entry) throw new Error('尚未选择工程目录');
      if (entry.running) throw new Error('当前会话有任务在运行，请等待完成后再压缩上下文');
      const budget = await entry.runtime.compactHistory();
      return { compacted: budget.compacted, budget };
    },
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
      handleAttachmentRoutes,
      handleWorkspaceRoutes,
      handleFsRoutes,
      handleGitRoutes,
      handleGovernanceRoutes,
      handleSessionRoutes,
      handleSettingsRoutes,
      handleTerminalRoutes,
      handleWorkflowRoutes,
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
      for (const finish of pendingQuestions.values()) finish(null);
      for (const controller of runningControllers.values()) controller.abort();
      await flushMetaSaves();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      for (const id of [...sessionRuntimes.keys()]) await disposeSessionRuntime(id);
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
