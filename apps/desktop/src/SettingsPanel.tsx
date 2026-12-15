import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { confirmDialog } from './dialogs';
import { Icon } from './icons';
import { UpdateSection } from './UpdateSection';
import {
  clampTerminalFontSize,
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  type UiPrefs,
} from './ui-prefs';
import { normalizeLocale, type Locale } from './i18n.ts';
import {
  DEFAULT_SUMMARY_MODEL,
  DEFAULT_VENDOR,
  findVendor,
  inferVendor,
  isVendorId,
  MODEL_VENDORS,
  type VendorId,
} from '../shared/model-vendors';
import { DEFAULT_AGENTS, type AgentProfile } from '../shared/agent-profiles';

type ProviderKind = 'mock' | 'openai';
type KeyField = 'modelApiKey' | 'summaryApiKey' | 'embeddingApiKey';
type KeySource = 'settings' | 'env' | 'fallback' | null;
type AccessMode = 'manual' | 'auto' | 'full';

const ACCESS_MODE_OPTIONS: Array<{ mode: AccessMode; label: string; description: string }> = [
  { mode: 'manual', label: '手动审批', description: '重要操作由你确认' },
  { mode: 'auto', label: '自动审批', description: '由 AI 审核，必要时再询问你' },
  { mode: 'full', label: '完全访问', description: '不经审批，直接在本机运行' },
];

interface KeyStatus {
  configured: boolean;
  source: KeySource;
}

interface PublicSettings {
  provider: ProviderKind;
  modelVendor: VendorId;
  modelBaseUrl: string;
  modelName: string;
  summaryBaseUrl: string;
  summaryModel: string;
  rerankModel: string;
  embeddingBaseUrl: string;
  embeddingModel: string;
  terminalShell: string;
  mcpServers: unknown[];
  agents: AgentProfile[];
  defaultAgent: string;
  accessMode: AccessMode;
  keyStatuses: Record<KeyField, KeyStatus>;
}

type FormState = Omit<PublicSettings, 'keyStatuses' | 'mcpServers' | 'agents' | 'defaultAgent'>;

const KEY_FIELDS: KeyField[] = ['modelApiKey', 'summaryApiKey', 'embeddingApiKey'];

function defaultSettings(): PublicSettings {
  const vendor = findVendor(DEFAULT_VENDOR);
  return {
    provider: 'openai',
    modelVendor: vendor.id,
    modelBaseUrl: vendor.baseUrl,
    modelName: vendor.defaultModel,
    summaryBaseUrl: 'https://api.deepseek.com/v1',
    summaryModel: DEFAULT_SUMMARY_MODEL,
    rerankModel: DEFAULT_SUMMARY_MODEL,
    embeddingBaseUrl: '',
    embeddingModel: 'text-embedding-3-small',
    terminalShell: '',
    mcpServers: [],
    agents: DEFAULT_AGENTS.map((agent) => ({ ...agent })),
    defaultAgent: DEFAULT_AGENTS[0]!.id,
    accessMode: 'manual',
    keyStatuses: {
      modelApiKey: { configured: false, source: null },
      summaryApiKey: { configured: false, source: null },
      embeddingApiKey: { configured: false, source: null },
    },
  };
}

function normalizeAgentProfiles(raw: unknown): AgentProfile[] {
  const list: AgentProfile[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
      const row = item as Record<string, unknown>;
      if (typeof row.id !== 'string' || typeof row.name !== 'string') continue;
      list.push({
        id: row.id,
        name: row.name,
        description: typeof row.description === 'string' ? row.description : '',
        instruction: typeof row.instruction === 'string' ? row.instruction : '',
      });
    }
  }
  return list.length > 0 ? list : DEFAULT_AGENTS.map((agent) => ({ ...agent }));
}

function normalizeKeyStatuses(raw: unknown): Record<KeyField, KeyStatus> {
  const out: Record<KeyField, KeyStatus> = {
    modelApiKey: { configured: false, source: null },
    summaryApiKey: { configured: false, source: null },
    embeddingApiKey: { configured: false, source: null },
  };
  if (raw === null || typeof raw !== 'object') return out;
  const record = raw as Record<string, unknown>;
  for (const field of KEY_FIELDS) {
    const item = record[field];
    if (item === null || typeof item !== 'object') continue;
    const status = item as { configured?: unknown; source?: unknown };
    const source =
      status.source === 'settings' || status.source === 'env' || status.source === 'fallback'
        ? status.source
        : null;
    out[field] = { configured: status.configured === true, source };
  }
  return out;
}

function normalizeSettings(raw: unknown): PublicSettings {
  const base = defaultSettings();
  if (raw === null || typeof raw !== 'object') return base;
  const record = raw as Record<string, unknown>;
  const text = (key: keyof FormState, fallback: string): string =>
    typeof record[key] === 'string' ? (record[key] as string) : fallback;
  const modelBaseUrl = text('modelBaseUrl', base.modelBaseUrl);
  const agents = normalizeAgentProfiles(record.agents);
  const defaultAgent =
    typeof record.defaultAgent === 'string' && agents.some((agent) => agent.id === record.defaultAgent)
      ? record.defaultAgent
      : agents[0]!.id;
  return {
    provider: record.provider === 'mock' ? 'mock' : record.provider === 'openai' ? 'openai' : base.provider,
    modelVendor: isVendorId(record.modelVendor) ? record.modelVendor : inferVendor(modelBaseUrl),
    modelBaseUrl,
    modelName: text('modelName', base.modelName),
    summaryBaseUrl: text('summaryBaseUrl', base.summaryBaseUrl),
    summaryModel: text('summaryModel', base.summaryModel),
    rerankModel: text('rerankModel', base.rerankModel),
    embeddingBaseUrl: text('embeddingBaseUrl', base.embeddingBaseUrl),
    embeddingModel: text('embeddingModel', base.embeddingModel),
    terminalShell: text('terminalShell', base.terminalShell),
    mcpServers: Array.isArray(record.mcpServers) ? record.mcpServers : [],
    agents,
    defaultAgent,
    accessMode:
      record.accessMode === 'auto' || record.accessMode === 'full'
        ? record.accessMode
        : 'manual',
    keyStatuses: normalizeKeyStatuses(record.keyStatuses),
  };
}

function formFromSettings(settings: PublicSettings): FormState {
  return {
    provider: settings.provider,
    modelVendor: settings.modelVendor,
    modelBaseUrl: settings.modelBaseUrl,
    modelName: settings.modelName,
    summaryBaseUrl: settings.summaryBaseUrl,
    summaryModel: settings.summaryModel,
    rerankModel: settings.rerankModel,
    embeddingBaseUrl: settings.embeddingBaseUrl,
    embeddingModel: settings.embeddingModel,
    terminalShell: settings.terminalShell,
    accessMode: settings.accessMode,
  };
}

function keyStatusLabel(status: KeyStatus): string {
  if (!status.configured) return '未配置';
  switch (status.source) {
    case 'settings':
      return '已配置（设置文件）';
    case 'env':
      return '已配置（环境变量）';
    case 'fallback':
      return '复用摘要 Key';
    default:
      return '已配置';
  }
}

interface KeyFieldRowProps {
  label: string;
  field: KeyField;
  value: string;
  status: KeyStatus;
  clearing: boolean;
  onChange: (value: string) => void;
  onToggleClear: () => void;
}

function KeyFieldRow({ label, field, value, status, clearing, onChange, onToggleClear }: KeyFieldRowProps) {
  const statusClass = clearing ? 'pending-clear' : status.configured ? 'configured' : 'empty';
  const placeholder = clearing
    ? '保存后将清除该 Key'
    : status.configured
      ? `${keyStatusLabel(status)}，留空保持不变`
      : '未配置，输入后保存';
  return (
    <div className="settings-key-field">
      <label className="settings-field">
        <span>{label}</span>
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={value}
          placeholder={placeholder}
          onChange={(event) => onChange(event.target.value)}
          name={field}
          id={`loom-settings-${field}`}
        />
      </label>
      <div className="settings-key-side">
        <span className={`settings-key-status ${statusClass}`}>
          {clearing ? '保存后清除' : keyStatusLabel(status)}
        </span>
        {status.source === 'settings' && (
          <button type="button" className="ghost-sm" onClick={onToggleClear} disabled={!status.configured && !clearing}>
            {clearing ? '撤销清除' : '清除已保存的 Key'}
          </button>
        )}
      </div>
    </div>
  );
}

interface SettingsPanelProps {
  uiPrefs: UiPrefs;
  onApplyUiPrefs: (next: UiPrefs) => void;
  onClose: () => void;
  onSaved?: () => void;
}

export function SettingsPanel({ uiPrefs, onApplyUiPrefs, onClose, onSaved }: SettingsPanelProps) {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [settings, setSettings] = useState<PublicSettings | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [keys, setKeys] = useState<Record<KeyField, string>>({
    modelApiKey: '',
    summaryApiKey: '',
    embeddingApiKey: '',
  });
  const [clearKeys, setClearKeys] = useState<Set<KeyField>>(new Set());
  const [mcpServersText, setMcpServersText] = useState('[]');
  const [agentProfiles, setAgentProfiles] = useState<AgentProfile[]>(() =>
    DEFAULT_AGENTS.map((agent) => ({ ...agent })),
  );
  const [defaultAgent, setDefaultAgent] = useState<string>(DEFAULT_AGENTS[0]!.id);
  const [memory, setMemory] = useState('');
  const [memoryNotice, setMemoryNotice] = useState<string | null>(null);
  const [memorySaving, setMemorySaving] = useState(false);
  const [fontSize, setFontSize] = useState<number>(clampTerminalFontSize(uiPrefs.terminalFontSize));
  const [locale, setLocale] = useState<Locale>(normalizeLocale(uiPrefs.locale));
  const fontSizeRef = useRef(fontSize);
  fontSizeRef.current = fontSize;
  const initialRef = useRef<{
    form: FormState;
    fontSize: number;
    locale: Locale;
    mcpServersText: string;
    agentsText: string;
    defaultAgent: string;
  } | null>(null);

  const applyLoaded = useCallback((loaded: PublicSettings) => {
    setSettings(loaded);
    const nextForm = formFromSettings(loaded);
    const nextMcpText = JSON.stringify(loaded.mcpServers ?? [], null, 2);
    const nextAgents = loaded.agents.map((agent) => ({ ...agent }));
    setForm(nextForm);
    setMcpServersText(nextMcpText);
    setAgentProfiles(nextAgents);
    setDefaultAgent(loaded.defaultAgent);
    initialRef.current = {
      form: nextForm,
      fontSize: clampTerminalFontSize(fontSizeRef.current),
      locale: normalizeLocale(uiPrefs.locale),
      mcpServersText: nextMcpText,
      agentsText: JSON.stringify(nextAgents),
      defaultAgent: loaded.defaultAgent,
    };
  }, [uiPrefs.locale]);

  const loadSettings = useCallback(async (): Promise<void> => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch(api('/api/settings'));
      const data = (await res.json().catch(() => ({}))) as { error?: string } & Partial<PublicSettings>;
      if (!res.ok) {
        setLoadError(data.error ?? '读取设置失败');
        return;
      }
      applyLoaded(normalizeSettings(data));
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [applyLoaded]);

  useEffect(() => {
    void loadSettings();
    void (async () => {
      try {
        const res = await fetch(api('/api/memory'));
        const data = (await res.json().catch(() => ({}))) as { content?: string };
        if (res.ok && typeof data.content === 'string') setMemory(data.content);
      } catch {
        // 记忆读取失败不阻塞设置界面。
      }
    })();
  }, [loadSettings]);

  const saveMemory = useCallback(async () => {
    setMemorySaving(true);
    setMemoryNotice(null);
    try {
      const res = await fetch(api('/api/memory'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: memory }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setMemoryNotice(data.error ?? '保存项目记忆失败');
        return;
      }
      setMemoryNotice('项目记忆已保存到 .loom/memory.md');
    } catch (err) {
      setMemoryNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setMemorySaving(false);
    }
  }, [memory]);

  const deleteMemory = useCallback(async () => {
    if (
      !(await confirmDialog({
        title: '清空项目记忆',
        message: '确定清空并删除项目记忆 .loom/memory.md？',
        confirmText: '删除',
        danger: true,
      }))
    ) {
      return;
    }
    setMemorySaving(true);
    setMemoryNotice(null);
    try {
      const res = await fetch(api('/api/memory'), { method: 'DELETE' });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setMemoryNotice(data.error ?? '删除项目记忆失败');
        return;
      }
      setMemory('');
      setMemoryNotice('项目记忆已删除');
    } catch (err) {
      setMemoryNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setMemorySaving(false);
    }
  }, []);

  const isDirty = useCallback((): boolean => {
    const initial = initialRef.current;
    if (!initial || !form) return false;
    if (fontSize !== initial.fontSize) return true;
    if (locale !== initial.locale) return true;
    if (mcpServersText !== initial.mcpServersText) return true;
    if (JSON.stringify(agentProfiles) !== initial.agentsText) return true;
    if (defaultAgent !== initial.defaultAgent) return true;
    if (clearKeys.size > 0) return true;
    if (KEY_FIELDS.some((field) => keys[field].trim().length > 0)) return true;
    return (Object.keys(form) as Array<keyof FormState>).some((key) => form[key] !== initial.form[key]);
  }, [form, fontSize, locale, mcpServersText, agentProfiles, defaultAgent, clearKeys, keys]);

  const handleClose = useCallback(async () => {
    if (saving) return;
    if (
      isDirty() &&
      !(await confirmDialog({
        title: '放弃修改',
        message: '放弃未保存的设置修改？',
        confirmText: '放弃修改',
        danger: true,
      }))
    ) {
      return;
    }
    onClose();
  }, [saving, isDirty, onClose]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (!saving) handleClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [handleClose, saving]);

  const updateField = useCallback(<K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((prev) => (prev ? { ...prev, [key]: value } : prev));
    setSavedNotice(null);
  }, []);

  const updateVendor = useCallback((value: string) => {
    const vendorId: VendorId = isVendorId(value) ? value : DEFAULT_VENDOR;
    const vendor = findVendor(vendorId);
    setForm((prev) => {
      if (!prev) return prev;
      if (vendorId === 'custom') return { ...prev, provider: 'openai', modelVendor: vendorId };
      return {
        ...prev,
        provider: 'openai',
        modelVendor: vendorId,
        modelBaseUrl: vendor.baseUrl,
        modelName: vendor.defaultModel,
      };
    });
    setSavedNotice(null);
  }, []);

  const updateAgent = useCallback((id: string, patch: Partial<AgentProfile>) => {
    setAgentProfiles((prev) => prev.map((agent) => (agent.id === id ? { ...agent, ...patch } : agent)));
    setSavedNotice(null);
  }, []);

  const addAgent = useCallback(() => {
    setAgentProfiles((prev) => {
      if (prev.length >= 20) return prev;
      const id = `custom-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      return [...prev, { id, name: '自定义智能体', description: '', instruction: '' }];
    });
    setSavedNotice(null);
  }, []);

  const removeAgent = useCallback(
    (id: string) => {
      if (agentProfiles.length <= 1) return;
      const remaining = agentProfiles.filter((agent) => agent.id !== id);
      setAgentProfiles(remaining);
      setDefaultAgent((current) => (current === id ? remaining[0]!.id : current));
      setSavedNotice(null);
    },
    [agentProfiles],
  );

  const updateKey = useCallback((field: KeyField, value: string) => {
    setKeys((prev) => ({ ...prev, [field]: value }));
    if (value.trim().length > 0) {
      setClearKeys((prev) => {
        if (!prev.has(field)) return prev;
        const next = new Set(prev);
        next.delete(field);
        return next;
      });
    }
    setSavedNotice(null);
  }, []);

  const toggleClearKey = useCallback((field: KeyField) => {
    setClearKeys((prev) => {
      const next = new Set(prev);
      if (next.has(field)) next.delete(field);
      else next.add(field);
      return next;
    });
    setKeys((prev) => ({ ...prev, [field]: '' }));
    setSavedNotice(null);
  }, []);

  const handleSave = useCallback(async () => {
    if (saving || !form) return;
    setSaving(true);
    setSaveError(null);
    setSavedNotice(null);
    try {
      let mcpServers: unknown = [];
      try {
        const parsed = JSON.parse(mcpServersText.trim().length === 0 ? '[]' : mcpServersText);
        if (!Array.isArray(parsed)) throw new Error('MCP 配置必须是 JSON 数组');
        mcpServers = parsed;
      } catch (err) {
        setSaveError(`MCP 服务器配置 JSON 无效：${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      const normalizedFontSize = clampTerminalFontSize(fontSize);
      const agentsPayload = agentProfiles.map((agent) => ({
        ...agent,
        name: agent.name.trim(),
        description: agent.description.trim(),
        instruction: agent.instruction.trim(),
      }));
      const res = await fetch(api('/api/settings'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...form,
          mcpServers,
          agents: agentsPayload,
          defaultAgent,
          ...keys,
          clearKeys: [...clearKeys],
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        settings?: unknown;
        error?: string;
      };
      if (!res.ok || !data.settings) {
        setSaveError(data.error ?? '保存设置失败');
        return;
      }
      const saved = normalizeSettings(data.settings);
      const nextMcpText = JSON.stringify(saved.mcpServers ?? [], null, 2);
      const nextAgents = saved.agents.map((agent) => ({ ...agent }));
      setSettings(saved);
      const nextForm = formFromSettings(saved);
      setForm(nextForm);
      setMcpServersText(nextMcpText);
      setAgentProfiles(nextAgents);
      setDefaultAgent(saved.defaultAgent);
      setKeys({ modelApiKey: '', summaryApiKey: '', embeddingApiKey: '' });
      setClearKeys(new Set());
      const normalizedLocale = normalizeLocale(locale);
      if (
        normalizedFontSize !== initialRef.current?.fontSize ||
        normalizedLocale !== initialRef.current?.locale
      ) {
        onApplyUiPrefs({ terminalFontSize: normalizedFontSize, locale: normalizedLocale });
      }
      setFontSize(normalizedFontSize);
      setLocale(normalizedLocale);
      initialRef.current = {
        form: nextForm,
        fontSize: normalizedFontSize,
        locale: normalizedLocale,
        mcpServersText: nextMcpText,
        agentsText: JSON.stringify(nextAgents),
        defaultAgent: saved.defaultAgent,
      };
      setSavedNotice('设置已保存：模型、检索与终端配置将在重启 Loom 后生效；智能体配置与界面偏好已立即应用。');
      onSaved?.();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [
    saving,
    form,
    fontSize,
    locale,
    mcpServersText,
    agentProfiles,
    defaultAgent,
    keys,
    clearKeys,
    onApplyUiPrefs,
    onSaved,
  ]);

  const statuses = settings?.keyStatuses;
  const activeVendor = form ? findVendor(form.modelVendor) : findVendor(DEFAULT_VENDOR);
  const modelOptions =
    activeVendor.models.some((model) => model.id === form?.modelName) || !form?.modelName
      ? activeVendor.models
      : [...activeVendor.models, { id: form.modelName, label: `${form.modelName}（当前模型）` }];
  return (
    <div className="settings-overlay" role="dialog" aria-modal="true" aria-label="设置">
      <div className="settings-panel">
        <div className="settings-head">
          <div className="settings-title">
            <Icon name="settings" size={14} />
            设置
          </div>
          <button type="button" className="icon-btn tiny" onClick={handleClose} title="关闭设置">
            <Icon name="close" size={13} />
          </button>
        </div>
        <div className="settings-body">
          {loading ? (
            <div className="settings-loading">
              <span className="spinner" />
              正在读取设置…
            </div>
          ) : loadError ? (
            <div className="settings-banner error">
              {loadError}
              <button type="button" className="ghost-sm" onClick={() => void loadSettings()}>
                重试
              </button>
            </div>
          ) : form && settings && statuses ? (
            <>
              {savedNotice && <div className="settings-banner success">{savedNotice}</div>}
              {saveError && <div className="settings-banner error">{saveError}</div>}
              <div className="settings-note">
                模型、检索与终端配置保存在本机设置文件中，重启 Loom 后生效；API Key 仅写入本地文件，不会回显到界面。
              </div>

              <section className="settings-section">
                <div className="settings-section-title">智能体</div>
                <div className="settings-note">
                  智能体用于在任务前附加可选的指令偏好，所有智能体均拥有完整的读写与命令执行能力；默认的「开发」模式不追加任何额外指令。修改保存后立即生效。
                </div>
                <label className="settings-field">
                  <span>默认智能体</span>
                  <select
                    value={defaultAgent}
                    onChange={(event) => {
                      setDefaultAgent(event.target.value);
                      setSavedNotice(null);
                    }}
                  >
                    {agentProfiles.map((agent) => (
                      <option key={agent.id} value={agent.id}>
                        {agent.name || agent.id}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="agent-config-list">
                  {agentProfiles.map((agent) => (
                    <div
                      key={agent.id}
                      className={`agent-config-item ${defaultAgent === agent.id ? 'active' : ''}`}
                    >
                      <div className="agent-config-head">
                        <span className="agent-config-name">
                          {agent.name || '未命名智能体'}
                          {defaultAgent === agent.id && <span className="agent-default-tag">默认</span>}
                        </span>
                        <div className="head-actions">
                          {defaultAgent !== agent.id && (
                            <button
                              type="button"
                              className="ghost-sm"
                              onClick={() => {
                                setDefaultAgent(agent.id);
                                setSavedNotice(null);
                              }}
                            >
                              设为默认
                            </button>
                          )}
                          <button
                            type="button"
                            className="ghost-sm danger-text"
                            disabled={agentProfiles.length <= 1}
                            onClick={() => removeAgent(agent.id)}
                          >
                            删除
                          </button>
                        </div>
                      </div>
                      <div className="settings-grid">
                        <label className="settings-field">
                          <span>名称</span>
                          <input
                            value={agent.name}
                            maxLength={40}
                            onChange={(event) => updateAgent(agent.id, { name: event.target.value })}
                            spellCheck={false}
                          />
                        </label>
                        <label className="settings-field">
                          <span>说明</span>
                          <input
                            value={agent.description}
                            maxLength={200}
                            placeholder="显示在智能体选择菜单中"
                            onChange={(event) => updateAgent(agent.id, { description: event.target.value })}
                            spellCheck={false}
                          />
                        </label>
                      </div>
                      <label className="settings-field">
                        <span>附加指令（可选，仅填写时才附加到任务提示词）</span>
                        <textarea
                          className="memory-textarea agent-instruction"
                          rows={2}
                          value={agent.instruction}
                          placeholder="留空表示不做任何额外处理"
                          onChange={(event) => updateAgent(agent.id, { instruction: event.target.value })}
                          spellCheck={false}
                        />
                      </label>
                    </div>
                  ))}
                </div>
                <div className="memory-actions">
                  <button
                    type="button"
                    className="ghost-sm"
                    onClick={addAgent}
                    disabled={agentProfiles.length >= 20}
                  >
                    ＋ 新增智能体
                  </button>
                  <span className="settings-note">可自定义名称、说明与附加指令</span>
                </div>
              </section>

              <section className="settings-section">
                <div className="settings-section-title">访问权限</div>
                <div className="settings-note">
                  控制 Agent 对需要审批操作的处理方式；也可以在输入区左下角快捷切换，保存后立即生效。
                </div>
                <div className="access-settings-options">
                  {ACCESS_MODE_OPTIONS.map((option) => {
                    const selected = form.accessMode === option.mode;
                    return (
                      <button
                        key={option.mode}
                        type="button"
                        className={`access-setting-option access-option-${option.mode} ${selected ? 'selected' : ''}`}
                        onClick={() => updateField('accessMode', option.mode)}
                        aria-pressed={selected}
                      >
                        <span className="access-option-text">
                          <strong>{option.label}</strong>
                          <span>{option.description}</span>
                        </span>
                        {selected && (
                          <span className="access-option-check">
                            <Icon name="check" size={14} />
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </section>

              <section className="settings-section">
                <div className="settings-section-title">模型服务</div>
                <div className="settings-grid">
                  <label className="settings-field">
                    <span>Provider</span>
                    <select
                      value={form.provider}
                      onChange={(event) =>
                        updateField('provider', event.target.value === 'openai' ? 'openai' : 'mock')
                      }
                    >
                      <option value="openai">模型厂商 API（OpenAI 兼容）</option>
                      <option value="mock">演示模式（mock，无需 API Key）</option>
                    </select>
                  </label>
                  <label className="settings-field">
                    <span>模型厂商</span>
                    <select
                      value={form.modelVendor}
                      onChange={(event) => updateVendor(event.target.value)}
                    >
                      {MODEL_VENDORS.map((vendor) => (
                        <option key={vendor.id} value={vendor.id}>
                          {vendor.label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <div className="settings-grid">
                  <label className="settings-field">
                    <span>模型名称</span>
                    {form.modelVendor === 'custom' ? (
                      <input
                        value={form.modelName}
                        placeholder="例如 deepseek-flash"
                        onChange={(event) => updateField('modelName', event.target.value)}
                        spellCheck={false}
                      />
                    ) : (
                      <select
                        value={form.modelName}
                        onChange={(event) => updateField('modelName', event.target.value)}
                      >
                        {modelOptions.map((model) => (
                          <option key={model.id} value={model.id}>
                            {model.label}
                          </option>
                        ))}
                      </select>
                    )}
                  </label>
                  <label className="settings-field">
                    <span>模型 Base URL</span>
                    <input
                      value={form.modelBaseUrl}
                      placeholder={activeVendor.baseUrl || 'https://api.example.com/v1'}
                      onChange={(event) => updateField('modelBaseUrl', event.target.value)}
                      spellCheck={false}
                    />
                  </label>
                </div>
                <KeyFieldRow
                  label={`${activeVendor.id === 'custom' ? '模型' : activeVendor.label.replace(/（.*/, '')} API Key`}
                  field="modelApiKey"
                  value={keys.modelApiKey}
                  status={statuses.modelApiKey}
                  clearing={clearKeys.has('modelApiKey')}
                  onChange={(value) => updateKey('modelApiKey', value)}
                  onToggleClear={() => toggleClearKey('modelApiKey')}
                />
                <div className="settings-note">{activeVendor.apiKeyHint}；API Key 仅保存到本机设置文件。</div>
              </section>

              <section className="settings-section">
                <div className="settings-section-title">摘要与重排</div>
                <div className="settings-grid">
                  <label className="settings-field">
                    <span>摘要模型</span>
                    <input
                      value={form.summaryModel}
                      onChange={(event) => updateField('summaryModel', event.target.value)}
                      spellCheck={false}
                    />
                  </label>
                  <label className="settings-field">
                    <span>重排模型</span>
                    <input
                      value={form.rerankModel}
                      placeholder="留空复用摘要模型"
                      onChange={(event) => updateField('rerankModel', event.target.value)}
                      spellCheck={false}
                    />
                  </label>
                </div>
                <label className="settings-field">
                  <span>摘要 Base URL</span>
                  <input
                    value={form.summaryBaseUrl}
                    onChange={(event) => updateField('summaryBaseUrl', event.target.value)}
                    spellCheck={false}
                  />
                </label>
                <KeyFieldRow
                  label="摘要 API Key"
                  field="summaryApiKey"
                  value={keys.summaryApiKey}
                  status={statuses.summaryApiKey}
                  clearing={clearKeys.has('summaryApiKey')}
                  onChange={(value) => updateKey('summaryApiKey', value)}
                  onToggleClear={() => toggleClearKey('summaryApiKey')}
                />
              </section>

              <section className="settings-section">
                <div className="settings-section-title">向量检索</div>
                <div className="settings-grid">
                  <label className="settings-field">
                    <span>嵌入模型</span>
                    <input
                      value={form.embeddingModel}
                      onChange={(event) => updateField('embeddingModel', event.target.value)}
                      spellCheck={false}
                    />
                  </label>
                  <label className="settings-field">
                    <span>嵌入 Base URL</span>
                    <input
                      value={form.embeddingBaseUrl}
                      placeholder="留空关闭 OpenAI 兼容嵌入"
                      onChange={(event) => updateField('embeddingBaseUrl', event.target.value)}
                      spellCheck={false}
                    />
                  </label>
                </div>
                <KeyFieldRow
                  label="嵌入 API Key"
                  field="embeddingApiKey"
                  value={keys.embeddingApiKey}
                  status={statuses.embeddingApiKey}
                  clearing={clearKeys.has('embeddingApiKey')}
                  onChange={(value) => updateKey('embeddingApiKey', value)}
                  onToggleClear={() => toggleClearKey('embeddingApiKey')}
                />
              </section>

              <section className="settings-section">
                <div className="settings-section-title">终端</div>
                <label className="settings-field">
                  <span>Shell 路径</span>
                  <input
                    value={form.terminalShell}
                    placeholder="留空使用系统默认（Windows PowerShell / Unix $SHELL）"
                    onChange={(event) => updateField('terminalShell', event.target.value)}
                    spellCheck={false}
                  />
                </label>
              </section>

              <UpdateSection />

              <section className="settings-section">
                <div className="settings-section-title">MCP 服务器</div>
                <div className="settings-note">
                  JSON 数组配置 MCP 长尾工具，支持 stdio（command/args）与 Streamable HTTP（url/headers）；保存后重启 Loom 生效。
                </div>
                <textarea
                  className="memory-textarea"
                  value={mcpServersText}
                  rows={5}
                  placeholder={'[\n  { "name": "demo", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-everything"] },\n  { "name": "remote", "transport": "http", "url": "https://mcp.example.com/mcp" }\n]'}
                  onChange={(event) => {
                    setMcpServersText(event.target.value);
                    setSavedNotice(null);
                  }}
                  spellCheck={false}
                />
              </section>

              <section className="settings-section">
                <div className="settings-section-title">项目记忆</div>
                <div className="settings-note">
                  .loom/memory.md 记录项目构建命令、测试入口与踩过的坑，会注入 Agent 上下文；Agent 写入需经审批，可在此审阅与删除。
                </div>
                {memoryNotice && <div className="settings-note">{memoryNotice}</div>}
                <textarea
                  className="memory-textarea"
                  value={memory}
                  rows={5}
                  placeholder="例如：&#10;- 测试命令：npm test&#10;- 不要用 try/catch 兜底，团队规范要求显式判空"
                  onChange={(event) => {
                    setMemory(event.target.value);
                    setMemoryNotice(null);
                  }}
                  spellCheck={false}
                />
                <div className="memory-actions">
                  <button
                    type="button"
                    className="btn-primary sm"
                    onClick={() => void saveMemory()}
                    disabled={memorySaving}
                  >
                    {memorySaving ? '保存中…' : '保存项目记忆'}
                  </button>
                  <button
                    type="button"
                    className="ghost-sm danger-text"
                    onClick={() => void deleteMemory()}
                    disabled={memorySaving || memory.length === 0}
                  >
                    清空并删除
                  </button>
                </div>
              </section>

              <section className="settings-section">
                <div className="settings-section-title">界面偏好</div>
                <label className="settings-field">
                  <span>界面语言 / Language</span>
                  <select
                    value={locale}
                    onChange={(event) => {
                      setLocale(normalizeLocale(event.target.value));
                      setSavedNotice(null);
                    }}
                  >
                    <option value="zh-CN">简体中文</option>
                    <option value="en-US">English</option>
                  </select>
                </label>
                <div className="settings-field">
                  <span>终端字号（{fontSize}px，保存后立即生效）</span>
                  <div className="settings-range-row">
                    <input
                      type="range"
                      min={MIN_TERMINAL_FONT_SIZE}
                      max={MAX_TERMINAL_FONT_SIZE}
                      step={1}
                      value={fontSize}
                      onChange={(event) => {
                        setFontSize(clampTerminalFontSize(Number(event.target.value)));
                        setSavedNotice(null);
                      }}
                    />
                    <span className="settings-range-value">{fontSize}px</span>
                  </div>
                </div>
              </section>
            </>
          ) : null}
        </div>
        {form && settings && !loading && !loadError && (
          <div className="settings-foot">
            <span className="settings-hint">按 Esc 关闭</span>
            <span className="spacer" />
            <button type="button" className="ghost-sm" onClick={handleClose} disabled={saving}>
              取消
            </button>
            <button
              type="button"
              className="btn-primary sm"
              onClick={() => void handleSave()}
              disabled={saving}
            >
              {saving ? '保存中…' : '保存设置'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
