import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFileSync } from 'node:fs';

export type McpTransport = 'stdio' | 'http';

export interface McpServerConfig {
  name: string;
  /** 未设置时：有 command 走 stdio，否则有 url 走 http。 */
  transport?: McpTransport;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Streamable HTTP MCP 端点。 */
  url?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface McpToolInfo {
  server: string;
  name: string;
  description: string;
  inputSchema: unknown;
}

interface JsonRpcResponse {
  id?: number | string;
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** 解析 LOOM_MCP_SERVERS：支持 JSON 字符串或 JSON 文件路径。 */
export function loadMcpServersFromEnv(raw: string | undefined = process.env.LOOM_MCP_SERVERS): McpServerConfig[] {
  if (!raw || raw.trim().length === 0) return [];
  let text = raw.trim();
  try {
    if (!text.startsWith('[') && !text.startsWith('{')) {
      text = readFileSync(text, 'utf8');
    }
    const parsed: unknown = JSON.parse(text);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const configs: McpServerConfig[] = [];
    for (const item of list) {
      if (item === null || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const hasCommand = typeof obj.command === 'string' && obj.command.trim().length > 0;
      const hasUrl = typeof obj.url === 'string' && obj.url.trim().length > 0;
      const transport: McpTransport =
        obj.transport === 'http' || (!hasCommand && hasUrl) ? 'http' : 'stdio';
      if (transport === 'stdio' && !hasCommand) continue;
      if (transport === 'http' && !hasUrl) continue;
      const fallbackName = transport === 'http' ? String(obj.url) : String(obj.command);
      const name = typeof obj.name === 'string' && obj.name.trim().length > 0 ? obj.name.trim() : fallbackName;
      const args = Array.isArray(obj.args) ? obj.args.filter((arg): arg is string => typeof arg === 'string') : [];
      const env =
        obj.env !== null && typeof obj.env === 'object' && !Array.isArray(obj.env)
          ? Object.fromEntries(
              Object.entries(obj.env as Record<string, unknown>).filter(
                (entry): entry is [string, string] => typeof entry[1] === 'string',
              ),
            )
          : undefined;
      const headers =
        obj.headers !== null && typeof obj.headers === 'object' && !Array.isArray(obj.headers)
          ? Object.fromEntries(
              Object.entries(obj.headers as Record<string, unknown>).filter(
                (entry): entry is [string, string] => typeof entry[1] === 'string',
              ),
            )
          : undefined;
      configs.push({
        name,
        transport,
        ...(hasCommand ? { command: obj.command as string } : {}),
        ...(transport === 'stdio' ? { args } : {}),
        ...(typeof obj.cwd === 'string' ? { cwd: obj.cwd } : {}),
        ...(env ? { env } : {}),
        ...(hasUrl ? { url: (obj.url as string).trim() } : {}),
        ...(headers ? { headers } : {}),
        ...(typeof obj.timeoutMs === 'number' && Number.isFinite(obj.timeoutMs)
          ? { timeoutMs: obj.timeoutMs }
          : {}),
      });
    }
    return configs;
  } catch (err) {
    console.error('[loom][mcp] 解析 LOOM_MCP_SERVERS 失败:', err instanceof Error ? err.message : err);
    return [];
  }
}

/** 轻量 MCP stdio JSON-RPC 客户端（initialize / tools/list / tools/call）。 */
export class McpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private buffer = '';
  private closed = false;

  constructor(readonly name: string, config: McpServerConfig, private readonly timeoutMs = config.timeoutMs ?? 10_000) {
    if (!config.command) throw new Error(`MCP stdio 服务器 ${name} 缺少 command`);
    const env: NodeJS.ProcessEnv = { ...process.env, ...(config.env ?? {}) };
    this.child = spawn(config.command, config.args ?? [], {
      cwd: config.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.onData(chunk));
    this.child.stderr.on('data', (chunk: string) => {
      const text = chunk.trim();
      if (text.length > 0) console.error(`[loom][mcp:${this.name}] ${text.slice(0, 500)}`);
    });
    this.child.on('error', (err) => this.failAll(new Error(`MCP 进程启动失败: ${err.message}`)));
    this.child.on('exit', (code) => {
      if (!this.closed) this.failAll(new Error(`MCP 进程已退出（code=${code ?? 'null'}）`));
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    while (true) {
      const index = this.buffer.indexOf('\n');
      if (index < 0) break;
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line.length === 0) continue;
      let message: JsonRpcResponse;
      try {
        message = JSON.parse(line) as JsonRpcResponse;
      } catch {
        continue;
      }
      if (typeof message.id !== 'number') continue;
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(new Error(message.error.message ?? `JSON-RPC 错误（${message.error.code ?? 'unknown'}）`));
      } else {
        pending.resolve(message.result);
      }
    }
  }

  private failAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('MCP 客户端已关闭'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP 请求超时: ${method}`));
      }, this.timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private notify(method: string, params: Record<string, unknown> = {}): void {
    if (this.closed) return;
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    } catch {
      // 忽略通知写入失败。
    }
  }

  async initialize(): Promise<void> {
    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'loom', version: '0.1.0' },
    });
    this.notify('notifications/initialized');
  }

  async listTools(): Promise<McpToolInfo[]> {
    const result = (await this.request('tools/list', {})) as {
      tools?: Array<{ name?: string; description?: string; inputSchema?: unknown }>;
    };
    const tools = Array.isArray(result?.tools) ? result.tools : [];
    return tools
      .filter((tool) => typeof tool.name === 'string' && tool.name.length > 0)
      .map((tool) => ({
        server: this.name,
        name: tool.name!,
        description: typeof tool.description === 'string' ? tool.description : '',
        inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
      }));
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
    const result = (await this.request('tools/call', { name, arguments: args })) as {
      content?: Array<{ type?: string; text?: string }>;
      isError?: boolean;
    };
    const text = (Array.isArray(result?.content) ? result.content : [])
      .map((block) => (typeof block?.text === 'string' ? block.text : ''))
      .filter(Boolean)
      .join('\n');
    return { ok: result?.isError !== true, text };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error('MCP 客户端已关闭'));
    try {
      this.child.stdin.end();
      this.child.kill();
    } catch {
      // 忽略关闭失败。
    }
  }
}

function parseToolListResult(result: unknown, server: string): McpToolInfo[] {
  const tools = Array.isArray((result as { tools?: unknown })?.tools)
    ? ((result as { tools: Array<{ name?: string; description?: string; inputSchema?: unknown }> }).tools)
    : [];
  return tools
    .filter((tool) => typeof tool.name === 'string' && tool.name.length > 0)
    .map((tool) => ({
      server,
      name: tool.name!,
      description: typeof tool.description === 'string' ? tool.description : '',
      inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
    }));
}

function parseCallToolResult(result: unknown): { ok: boolean; text: string } {
  const payload = result as { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
  const text = (Array.isArray(payload?.content) ? payload.content : [])
    .map((block) => (typeof block?.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n');
  return { ok: payload?.isError !== true, text };
}

/** MCP Streamable HTTP 客户端（POST JSON-RPC，支持 JSON 与 SSE 响应）。 */
export class McpHttpClient {
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private sessionId: string | undefined;
  private nextId = 1;
  private closed = false;

  constructor(readonly name: string, config: McpServerConfig) {
    if (!config.url) throw new Error(`MCP HTTP 服务器 ${name} 缺少 url`);
    this.url = config.url;
    this.headers = config.headers ?? {};
    this.timeoutMs = config.timeoutMs ?? 10_000;
    this.fetchImpl = fetch;
  }

  private async post(body: Record<string, unknown>): Promise<Response> {
    if (this.closed) throw new Error('MCP 客户端已关闭');
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...this.headers,
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
    };
    const response = await this.fetchImpl(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const session = response.headers.get('mcp-session-id');
    if (session) this.sessionId = session;
    return response;
  }

  private async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    let response: Response;
    try {
      response = await this.post({ jsonrpc: '2.0', id, method, params });
    } catch (err) {
      throw new Error(`MCP HTTP 请求失败: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`MCP HTTP 请求失败: HTTP ${response.status}`);
    }
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    const raw = await response.text();
    let message: JsonRpcResponse | undefined;
    if (contentType.includes('text/event-stream')) {
      for (const line of raw.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data.length === 0 || data === '[DONE]') continue;
        try {
          const parsed = JSON.parse(data) as JsonRpcResponse;
          if (parsed.id === id) {
            message = parsed;
            break;
          }
        } catch {
          // 忽略无法解析的事件帧。
        }
      }
    } else {
      try {
        message = JSON.parse(raw) as JsonRpcResponse;
      } catch {
        throw new Error('MCP HTTP 返回了非法 JSON');
      }
    }
    if (!message) throw new Error(`MCP HTTP 未返回匹配响应: ${method}`);
    if (message.error) {
      throw new Error(message.error.message ?? `JSON-RPC 错误（${message.error.code ?? 'unknown'}）`);
    }
    return message.result;
  }

  private async notify(method: string, params: Record<string, unknown> = {}): Promise<void> {
    if (this.closed) return;
    try {
      const response = await this.post({ jsonrpc: '2.0', method, params });
      await response.body?.cancel().catch(() => undefined);
    } catch {
      // 通知失败不阻塞初始化。
    }
  }

  async initialize(): Promise<void> {
    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'loom', version: '0.1.0' },
    });
    await this.notify('notifications/initialized');
  }

  async listTools(): Promise<McpToolInfo[]> {
    return parseToolListResult(await this.request('tools/list', {}), this.name);
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
    return parseCallToolResult(await this.request('tools/call', { name, arguments: args }));
  }

  close(): void {
    this.closed = true;
  }
}

export type McpClientLike = McpClient | McpHttpClient;

/** 管理多个 MCP 服务器：发现工具目录、按查询匹配并代理工具调用。 */
export type McpServerState = 'idle' | 'connecting' | 'connected' | 'failed';

export interface McpServerStatus {
  name: string;
  transport: McpTransport;
  connected: boolean;
  tools: number;
  state?: McpServerState;
  error?: string;
}

export class McpManager {
  private readonly clients = new Map<string, McpClientLike>();
  private catalog: McpToolInfo[] = [];
  private connected = false;
  private connectPromise: Promise<void> | undefined;
  private readonly statuses = new Map<string, McpServerStatus>();

  constructor(private readonly configs: McpServerConfig[]) {
    for (const config of configs) {
      const transport: McpTransport =
        config.transport === 'http' || (!config.command && !!config.url) ? 'http' : 'stdio';
      this.statuses.set(config.name, {
        name: config.name,
        transport,
        connected: false,
        tools: 0,
        state: 'idle',
      });
    }
  }

  async connect(): Promise<void> {
    if (this.connectPromise) return this.connectPromise;
    if (this.connected) return;
    this.connected = true;
    this.connectPromise = this.runConnect();
    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = undefined;
    }
  }

  private async runConnect(): Promise<void> {
    for (const config of this.configs) {
      const transport: McpTransport =
        config.transport === 'http' || (!config.command && !!config.url) ? 'http' : 'stdio';
      this.statuses.set(config.name, {
        name: config.name,
        transport,
        connected: false,
        tools: 0,
        state: 'connecting',
      });
      try {
        const timeoutMs = config.timeoutMs ?? 10_000;
        const client =
          transport === 'http'
            ? new McpHttpClient(config.name, config)
            : new McpClient(config.name, config, timeoutMs);
        this.clients.set(config.name, client);
        await client.initialize();
        const tools = await client.listTools();
        this.catalog.push(...tools);
        this.statuses.set(config.name, {
          name: config.name,
          transport,
          connected: true,
          tools: tools.length,
          state: 'connected',
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[loom][mcp:${config.name}] 初始化失败:`, message);
        const client = this.clients.get(config.name);
        client?.close();
        this.clients.delete(config.name);
        this.statuses.set(config.name, {
          name: config.name,
          transport,
          connected: false,
          tools: 0,
          state: 'failed',
          error: message,
        });
      }
    }
  }

  /** 重新探活所有 MCP 服务器（关闭旧连接后按最新配置重连）。 */
  async reconnect(): Promise<void> {
    if (this.connectPromise) {
      try {
        await this.connectPromise;
      } catch {
        // 忽略上一次连接失败，继续按最新状态重连。
      }
    }
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
    this.catalog = [];
    this.connected = false;
    for (const config of this.configs) {
      const transport: McpTransport =
        config.transport === 'http' || (!config.command && !!config.url) ? 'http' : 'stdio';
      this.statuses.set(config.name, {
        name: config.name,
        transport,
        connected: false,
        tools: 0,
        state: 'idle',
      });
    }
    await this.connect();
  }

  /** 各服务器连接状态（按配置顺序），供界面展示健康度。 */
  getStatuses(): McpServerStatus[] {
    return this.configs.map(
      (config) =>
        this.statuses.get(config.name) ?? {
          name: config.name,
          transport:
            config.transport === 'http' || (!config.command && !!config.url) ? 'http' : 'stdio',
          connected: false,
          tools: 0,
          state: 'idle',
        },
    );
  }

  listTools(): McpToolInfo[] {
    return [...this.catalog];
  }

  search(query: string, limit = 8): McpToolInfo[] {
    const trimmed = query.trim().toLowerCase();
    if (trimmed.length === 0) return this.catalog.slice(0, limit);
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    const scored = this.catalog
      .map((tool) => {
        const haystack = `${tool.server} ${tool.name} ${tool.description}`.toLowerCase();
        const score = tokens.reduce((sum, token) => sum + (haystack.includes(token) ? 1 : 0), 0);
        return { tool, score };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((item) => item.tool);
  }

  async callTool(server: string, tool: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
    const client = this.clients.get(server);
    if (!client) return { ok: false, text: `未配置或未连接的 MCP 服务器: ${server}` };
    try {
      return await client.callTool(tool, args);
    } catch (err) {
      return { ok: false, text: `MCP 调用失败: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  close(): void {
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
  }
}
