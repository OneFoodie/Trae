export type Locale = 'zh-CN' | 'en-US';

type Dict = Record<string, string>;

const zh: Dict = {
  'app.searchPlaceholder': '搜索文件、符号或向 Agent 提问…',
  'app.bridgeConnected': '已连接本地桥接',
  'app.sandbox': '沙箱',
  'app.provider': '模型',
  'state.idle': '空闲',
  'state.thinking': '思考中',
  'state.streaming': '输出中',
  'state.tool_running': '执行工具',
  'state.awaiting_approval': '等待审批',
  'state.awaiting_user': '等待回答',
  'state.review': '待审阅',
  'state.paused': '已暂停',
  'state.completed': '已完成',
  'state.error': '出错',
  'provider.offline': '离线模式：',
  'provider.degraded': '降级模式：',
  'provider.retry': '重试',
  'composer.placeholder': '{mode} 模式：描述任务，输入 / 或 @ 插入文件、Skill、MCP 块…',
  'composer.footer': 'Enter 发送 · Shift+Enter 换行 · / 或 @ 插入块',
  'review.banner': '有 {count} 个文件等待审阅，处理完成前不能发送新消息',
  'review.acceptAll': '接受全部变更',
  'review.locked': '请先处理待审阅的变更（保留、拒绝或撤销）',
  'question.title': '需要你的选择',
  'question.answered': '已回答',
  'question.placeholder': '或输入自定义回答…',
  'question.submit': '提交回答',
  'settings.language': '界面语言',
  'settings.memoryTitle': '项目记忆',
  'settings.mcpTitle': 'MCP 服务器',
};

const en: Dict = {
  'app.searchPlaceholder': 'Search files, symbols, or ask the Agent…',
  'app.bridgeConnected': 'Local bridge connected',
  'app.sandbox': 'Sandbox',
  'app.provider': 'Model',
  'state.idle': 'Idle',
  'state.thinking': 'Thinking',
  'state.streaming': 'Streaming',
  'state.tool_running': 'Running tool',
  'state.awaiting_approval': 'Awaiting approval',
  'state.awaiting_user': 'Awaiting answer',
  'state.review': 'Review changes',
  'state.paused': 'Paused',
  'state.completed': 'Completed',
  'state.error': 'Error',
  'provider.offline': 'Offline mode: ',
  'provider.degraded': 'Degraded mode: ',
  'provider.retry': 'Retry',
  'composer.placeholder': '{mode} mode: describe the task, type / or @ to insert file, Skill or MCP blocks…',
  'composer.footer': 'Enter to send · Shift+Enter newline · / or @ to insert blocks',
  'review.banner': '{count} file(s) awaiting review. Resolve them before sending a new message',
  'review.acceptAll': 'Accept all changes',
  'review.locked': 'Resolve pending changes first (keep, reject, or undo)',
  'question.title': 'Your decision is needed',
  'question.answered': 'Answered',
  'question.placeholder': 'Or type a custom answer…',
  'question.submit': 'Submit',
  'settings.language': 'Language',
  'settings.memoryTitle': 'Project memory',
  'settings.mcpTitle': 'MCP servers',
};

const DICTIONARIES: Record<Locale, Dict> = { 'zh-CN': zh, 'en-US': en };

export function normalizeLocale(value: unknown): Locale {
  return value === 'en-US' ? 'en-US' : 'zh-CN';
}

export function translate(locale: Locale, key: string, params?: Record<string, string | number>): string {
  const template = DICTIONARIES[locale]?.[key] ?? DICTIONARIES['zh-CN'][key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    params[name] !== undefined ? String(params[name]) : match,
  );
}

export function createTranslator(locale: Locale): (key: string, params?: Record<string, string | number>) => string {
  return (key, params) => translate(locale, key, params);
}
