// SPDX-License-Identifier: MIT
// Copyright (c) 2026 DevMind Systems
import type {
  AgentTask,
  AiProvenance,
  AiRoutingMode,
  AuditLogEntry,
  ChatMessage,
  DebugAnalysis,
  ExtensionHostSnapshot,
  GitHubAccountStatus,
  GitHubCommitInfo,
  GitHubRemoteConfig,
  GitHubSyncResult,
  LaptopHardwareProfile,
  LlmProviderId,
  LocalAiConfig,
  LocalProfile,
  OllamaRuntimeStatus,
  PermissionLevel,
  PermissionPolicyRule,
  Project,
  ProjectBugAuditReport,
  PublicUserSession,
  SearchHit,
  SecurityFinding,
  TaskPriority,
  UsageLedger,
} from '../types/devmind';
import {
  cacheLocalProfiles,
  cacheProjects,
  cacheSingleProject,
  cacheTasks,
  getCachedLocalProfiles,
  getCachedProjectById,
  getCachedProjects,
  getCachedTasks,
  getPendingMutations,
  offlineCache,
  offlineCreateProject,
  offlineDeleteFile,
  offlineFormatFile,
  offlineSaveFile,
  offlineSearchRepo,
  offlineUpdateTaskPriority,
  rebuildProjectIndexLocally,
  removePendingMutation,
  scanOfflineSecurityFindings,
  updatePendingMutation,
} from './offlineStore';

export const DEFAULT_PROVIDER_ENDPOINTS: Record<
  LlmProviderId,
  { baseUrl: string; model: string }
> = {
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' },
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.5-flash',
  },
  anthropic: { baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-20250514' },
  groq: { baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
  nvidia: { baseUrl: 'https://integrate.api.nvidia.com/v1', model: 'meta/llama-3.1-70b-instruct' },
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  ollama: { baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5-coder:7b' },
  'custom-anthropic': { baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-20250514' },
  'custom-gemini': { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash' },
  'custom-responses': { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini' },
  custom: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
};

export function detectProviderFromApiKey(rawKey: string): LlmProviderId | null {
  const key = rawKey.trim().replace(/^["']+|["']+$/g, '');
  if (!key) return null;
  if (key.startsWith('nvapi-')) return 'nvidia';
  if (key.startsWith('sk-or-')) return 'openrouter';
  if (key.startsWith('sk-ant-')) return 'anthropic';
  if (key.startsWith('gsk_')) return 'groq';
  if (key.startsWith('AIza')) return 'gemini';
  return null;
}

export function providerProtocolHelp(provider: LlmProviderId): string {
  if (provider === 'custom-anthropic' || provider === 'anthropic') return 'Anthropic Messages protocol: use the API base URL ending in /v1. Requests use /messages and x-api-key authentication.';
  if (provider === 'custom-gemini') return 'Gemini native protocol: use the API base URL ending in /v1beta. Requests use models/{model}:generateContent.';
  if (provider === 'custom-responses') return 'OpenAI Responses protocol: use the API base URL ending in /v1. Requests use /responses with bearer authentication.';
  return 'OpenAI Chat Completions protocol: use the API base URL, usually ending in /v1. Requests use /chat/completions. For another API format, choose its matching custom protocol.';
}

export interface ProviderPreset {
  id: LlmProviderId;
  name: string;
  protocol: 'openai_compatible' | 'anthropic' | 'gemini_native' | 'openai_responses';
  defaultBaseUrl: string;
  defaultModel: string;
  requiresKey: boolean;
  suggestedModels: string[];
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

let memorySessionToken: string | null = null;

export function getStoredSessionToken(): string | null {
  if (memorySessionToken) return memorySessionToken;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const devmindToken = window.localStorage.getItem('devmind_session_token');
      if (devmindToken) return devmindToken;
      for (let i = 0; i < window.localStorage.length; i++) {
        const key = window.localStorage.key(i);
        if (key && (key.startsWith('sb-') || key.includes('supabase.auth.token'))) {
          const item = window.localStorage.getItem(key);
          if (item) {
            try {
              const parsed = JSON.parse(item);
              const token = parsed?.access_token || parsed?.currentSession?.access_token;
              if (token) return token;
            } catch {
              // Ignore parse error
            }
          }
        }
      }
    }
  } catch {
    // Ignore storage error
  }
  return null;
}

export function setStoredSessionToken(token: string | null): void {
  memorySessionToken = token;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      if (token) {
        window.localStorage.setItem('devmind_session_token', token);
      } else {
        window.localStorage.removeItem('devmind_session_token');
      }
    }
  } catch {
    // Ignore storage errors in restricted iframe/incognito
  }
}

function isNetworkFailure(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return true;
  if (err instanceof TypeError) return true;
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network request failed') ||
    msg.includes('load failed') ||
    msg.includes('offline')
  );
}

async function providerRequest<T>(url: string, init: RequestInit, token?: string): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 105_000);
  try {
    return await request<T>(url, { ...init, signal: controller.signal }, token);
  } catch (err) {
    if (controller.signal.aborted) throw new Error('Provider request timed out after 105 seconds. Check your endpoint and network, then retry.');
    throw err;
  } finally { clearTimeout(timeout); }
}

async function request<T>(url: string, init?: RequestInit, token = getStoredSessionToken()): Promise<T> {
  const isClientOffline = typeof navigator !== 'undefined' && !navigator.onLine;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-devmind-network': isClientOffline ? 'offline' : 'online',
    ...(init?.headers ? (init.headers as Record<string, string>) : {}),
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(url, {
    ...init,
    headers,
  });

  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    const textBody = await res.text().catch(() => '');
    if (res.status === 413) {
      throw new Error('Project files payload is too large (HTTP 413). Virtual environment (.venv / venv) or binary build folders should be excluded.');
    }
    throw new Error(textBody.slice(0, 150) || `Unexpected non-JSON response from ${url} (HTTP ${res.status}).`);
  }

  const payload = await res.json();
  if (!res.ok) {
    if (
      res.status === 401 &&
      !url.includes('/api/v1/auth/') &&
      !url.includes('/api/v1/local-profiles') &&
      getStoredSessionToken()
    ) {
      setStoredSessionToken(null);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('devmind:session-expired'));
      }
    }
    throw new Error(payload?.error || `Request failed (${res.status})`);
  }
  return payload as T;
}

export async function syncOfflineMutations(options?: {
  force?: boolean;
}): Promise<{ synced: number; remaining: number }> {
  const queue = await getPendingMutations();
  if (queue.length === 0) return { synced: 0, remaining: 0 };

  let synced = 0;
  const now = Date.now();
  const projectIdMap = new Map<string, string>();

  for (const item of queue) {
    if (item.id === undefined) continue;
    if (!options?.force && item.nextRetryAt && item.nextRetryAt > now) {
      continue;
    }

    try {
      if (item.type === 'createProject') {
        const res = await request<{ project: Project }>('/api/v1/projects', {
          method: 'POST',
          body: JSON.stringify(item.body),
        });
        projectIdMap.set(item.tempProjectId, res.project.id);
        await cacheSingleProject(res.project);
        await removePendingMutation(item.id);
        synced += 1;
      } else if (item.type === 'saveFile') {
        const resolvedProjectId = projectIdMap.get(item.projectId) ?? item.projectId;
        const res = await request<{ project: Project }>(
          `/api/v1/projects/${resolvedProjectId}/files`,
          {
            method: 'PUT',
            body: JSON.stringify({ path: item.path, content: item.content }),
          }
        );
        await cacheSingleProject(res.project);
        await removePendingMutation(item.id);
        synced += 1;
      } else if (item.type === 'deleteFile') {
        const resolvedProjectId = projectIdMap.get(item.projectId) ?? item.projectId;
        const res = await request<{ project: Project }>(
          `/api/v1/projects/${resolvedProjectId}/files`,
          {
            method: 'DELETE',
            body: JSON.stringify({ path: item.path }),
          }
        );
        await cacheSingleProject(res.project);
        await removePendingMutation(item.id);
        synced += 1;
      } else if (item.type === 'updateTaskPriority') {
        await request<{ task: AgentTask }>(`/api/v1/agent/tasks/${item.taskId}/priority`, {
          method: 'PATCH',
          body: JSON.stringify({ priority: item.priority }),
        });
        await removePendingMutation(item.id);
        synced += 1;
      }
    } catch (err) {
      const nextRetryCount = (item.retryCount ?? 0) + 1;
      const backoffMs = Math.min(60_000, 1_000 * Math.pow(2, Math.min(10, nextRetryCount)));
      const errMsg = err instanceof Error ? err.message : 'Mutation sync failed';
      if (isNetworkFailure(err) || nextRetryCount <= 5) {
        await updatePendingMutation({
          ...item,
          retryCount: nextRetryCount,
          nextRetryAt: Date.now() + backoffMs,
          lastError: errMsg,
        });
        if (isNetworkFailure(err)) {
          break;
        }
      } else {
        // Drop permanently invalid offline mutations after max retries so queue doesn't stall forever
        await removePendingMutation(item.id);
      }
    }
  }

  const remaining = (await getPendingMutations()).length;
  return { synced, remaining };
}

export const devmindApi = {
  getPresets: async () => {
    try {
      const res = await request<{ presets: ProviderPreset[] }>('/api/v1/providers');
      void offlineCache.savePresets(res.presets);
      return res;
    } catch (err) {
      if (isNetworkFailure(err)) {
        const cached = await offlineCache.getPresets();
        if (cached) return { presets: cached };
      }
      throw err;
    }
  },

  discoverModels: (body: { provider: LlmProviderId; baseUrl: string; apiKey: string; model: string }) =>
    providerRequest<{ models: string[] }>('/api/v1/auth/models', { method: 'POST', body: JSON.stringify(body) }),

  testLlmConnection: (body: {
    provider: LlmProviderId;
    baseUrl: string;
    model: string;
    apiKey: string;
  }) =>
    providerRequest<{ ok: boolean; latencyMs: number; model: string; replyPreview: string }>(
      '/api/v1/auth/test-llm',
      { method: 'POST', body: JSON.stringify(body) }
    ),

  login: async (body: {
    displayName: string;
    email: string;
    provider: LlmProviderId;
    baseUrl: string;
    model: string;
    apiKey: string;
    localWorkspaceOnly?: boolean;
  }) => {
    try {
      const res = await providerRequest<{ token: string; session: PublicUserSession }>('/api/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      void offlineCache.saveSession(res.session);
      return res;
    } catch (err) {
      if (body.localWorkspaceOnly && isNetworkFailure(err)) {
        const cachedSession = await offlineCache.getSession();
        const fallbackSession: PublicUserSession = cachedSession ?? {
          sessionId: 'offline_session',
          displayName: body.displayName || 'Developer',
          email: body.email || 'offline@workspace.local',
          llm: {
            provider: body.provider,
            baseUrl: body.baseUrl,
            model: body.model,
            hasApiKey: false,
            maskedKey: '',
            configured: false,
          },
          createdAt: new Date().toISOString(),
        };
        void offlineCache.saveSession(fallbackSession);
        return { token: 'offline_token', session: fallbackSession };
      }
      throw err;
    }
  },

  getSession: async () => {
    try {
      const res = await request<{ session: PublicUserSession }>('/api/v1/auth/session');
      void offlineCache.saveSession(res.session);
      return res;
    } catch (err) {
      if (isNetworkFailure(err)) {
        const cached = await offlineCache.getSession();
        if (cached) return { session: cached };
      }
      throw err;
    }
  },

  updateLlmConfig: (body: {
    provider: LlmProviderId;
    baseUrl: string;
    model: string;
    apiKey: string;
    clearKey?: boolean;
  }, sessionToken?: string) =>
    providerRequest<{ session: PublicUserSession }>('/api/v1/auth/llm-config', {
      method: 'PUT',
      body: JSON.stringify(body),
    }, sessionToken),

  logout: () => request<{ ok: boolean }>('/api/v1/auth/logout', { method: 'POST' }),

  configureSupabase: (supabaseUrl: string, supabaseAnonKey: string) =>
    request<{ ok: boolean; supabase: string }>('/api/v1/auth/supabase/config', {
      method: 'POST',
      body: JSON.stringify({ supabaseUrl, supabaseAnonKey }),
    }),

  verifySupabaseSession: (
    accessToken: string,
    supabaseConfig?: { supabaseUrl: string; supabaseAnonKey: string }
  ) =>
    request<{ token: string; session: PublicUserSession; supabaseUser: { id: string; email: string | null; displayName: string | null } }>(
      '/api/v1/auth/supabase/verify',
      {
        method: 'POST',
        body: JSON.stringify({ accessToken, ...supabaseConfig }),
      }
    ),

  // Offline-First Local Profiles (works with zero internet)
  listLocalProfiles: async () => {
    try {
      const res = await request<{ profiles: LocalProfile[] }>('/api/v1/local-profiles');
      void cacheLocalProfiles(res.profiles);
      return res;
    } catch (err) {
      if (isNetworkFailure(err)) {
        return { profiles: await getCachedLocalProfiles() };
      }
      throw err;
    }
  },

  createLocalProfile: async (body: {
    displayName: string;
    email?: string;
    passcode?: string;
    linkedCloudUid?: string;
    linkedCloudEmail?: string;
  }) => {
    const res = await request<{
      profile: LocalProfile;
      token: string;
      session: PublicUserSession;
    }>('/api/v1/local-profiles', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    void offlineCache.saveSession(res.session);
    return res;
  },

  unlockLocalProfile: async (profileId: string, passcode?: string) => {
    const res = await request<{
      profile: LocalProfile;
      token: string;
      session: PublicUserSession;
    }>(`/api/v1/local-profiles/${encodeURIComponent(profileId)}/unlock`, {
      method: 'POST',
      body: JSON.stringify({ passcode }),
    });
    void offlineCache.saveSession(res.session);
    return res;
  },

  linkProfileToCloud: (
    profileId: string,
    cloudUid: string | null,
    cloudEmail?: string | null
  ) =>
    request<{ profile: LocalProfile; session: PublicUserSession }>(
      `/api/v1/local-profiles/${encodeURIComponent(profileId)}/link-cloud`,
      {
        method: 'PATCH',
        body: JSON.stringify({ cloudUid, cloudEmail }),
      }
    ),

  deleteLocalProfile: (profileId: string) =>
    request<{ ok: boolean; profiles: LocalProfile[] }>(
      `/api/v1/local-profiles/${encodeURIComponent(profileId)}`,
      { method: 'DELETE' }
    ),

  // Local AI (Ollama) Detection & Hybrid AI Routing
  getLocalAiStatus: (host?: string) =>
    request<{ status: OllamaRuntimeStatus }>(
      host ? `/api/v1/ai/local/status?host=${encodeURIComponent(host)}` : '/api/v1/ai/local/status'
    ),

  updateAiRouting: async (body: {
    aiRoutingMode?: AiRoutingMode;
    localAi?: Partial<LocalAiConfig>;
  }) => {
    const res = await request<{ session: PublicUserSession }>('/api/v1/ai/routing', {
      method: 'PUT',
      body: JSON.stringify(body),
    });
    void offlineCache.saveSession(res.session);
    return res;
  },

  listProjects: async () => {
    try {
      const res = await request<{ projects: Project[] }>('/api/v1/projects');
      void cacheProjects(res.projects);
      return res;
    } catch (err) {
      if (isNetworkFailure(err)) {
        const cached = await getCachedProjects();
        return { projects: cached };
      }
      throw err;
    }
  },

  createProject: async (body: {
    name: string;
    description?: string;
    localPath?: string;
    isLocalWorkspace?: boolean;
    files: Array<{ path: string; content: string }>;
  }) => {
    try {
      const res = await request<{ project: Project }>('/api/v1/projects', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      void cacheSingleProject(res.project);
      return res;
    } catch (err) {
      if (isNetworkFailure(err)) {
        const project = await offlineCreateProject(body);
        return { project };
      }
      throw err;
    }
  },

  deleteProject: (projectId: string) =>
    request<{ ok: boolean; projects: Project[] }>(`/api/v1/projects/${projectId}`, {
      method: 'DELETE',
    }),

  reindexProject: async (projectId: string) => {
    try {
      const res = await request<{ project: Project }>(`/api/v1/projects/${projectId}/index`, {
        method: 'POST',
      });
      void cacheSingleProject(res.project);
      return res;
    } catch (err) {
      if (isNetworkFailure(err)) {
        const existing = await getCachedProjectById(projectId);
        if (existing) {
          const rebuilt = rebuildProjectIndexLocally(existing);
          await cacheSingleProject(rebuilt);
          await offlineCache.saveSecurity(projectId, scanOfflineSecurityFindings(rebuilt));
          return { project: rebuilt };
        }
      }
      throw err;
    }
  },

  saveFile: async (projectId: string, path: string, content: string) => {
    try {
      const res = await request<{ project: Project }>(`/api/v1/projects/${projectId}/files`, {
        method: 'PUT',
        body: JSON.stringify({ path, content }),
      });
      void cacheSingleProject(res.project);
      return res;
    } catch (err) {
      if (isNetworkFailure(err)) {
        const project = await offlineSaveFile(projectId, path, content);
        return { project };
      }
      throw err;
    }
  },

  deleteFile: async (projectId: string, path: string) => {
    try {
      const res = await request<{ project: Project }>(`/api/v1/projects/${projectId}/files`, {
        method: 'DELETE',
        body: JSON.stringify({ path }),
      });
      void cacheSingleProject(res.project);
      return res;
    } catch (err) {
      if (isNetworkFailure(err)) {
        const project = await offlineDeleteFile(projectId, path);
        return { project };
      }
      throw err;
    }
  },

  searchRepo: async (projectId: string, query: string) => {
    try {
      return await request<{ hits: SearchHit[] }>(`/api/v1/projects/${projectId}/search`, {
        method: 'POST',
        body: JSON.stringify({ query }),
      });
    } catch (err) {
      if (isNetworkFailure(err)) {
        const hits = await offlineSearchRepo(projectId, query);
        return { hits };
      }
      throw err;
    }
  },

  getSecurityFindings: async (projectId: string) => {
    try {
      const res = await request<{ findings: SecurityFinding[] }>(
        `/api/v1/projects/${projectId}/security`
      );
      void offlineCache.saveSecurity(projectId, res.findings);
      return res;
    } catch (err) {
      if (isNetworkFailure(err)) {
        const cached = await offlineCache.getSecurity(projectId);
        if (cached) return { findings: cached };
        const proj = await getCachedProjectById(projectId);
        return { findings: proj ? scanOfflineSecurityFindings(proj) : [] };
      }
      throw err;
    }
  },

  // Extensions Marketplace & Runtime Host
  getExtensionsHost: async (projectId?: string) => {
    try {
      const res = await request<{ host: ExtensionHostSnapshot }>(
        projectId
          ? `/api/v1/extensions?projectId=${encodeURIComponent(projectId)}`
          : '/api/v1/extensions'
      );
      void offlineCache.saveExtensionsHost(projectId, res.host);
      return res;
    } catch (err) {
      if (isNetworkFailure(err)) {
        const cached =
          (await offlineCache.getExtensionsHost(projectId)) ??
          (await offlineCache.getExtensionsHost(undefined));
        if (cached) return { host: cached };
      }
      throw err;
    }
  },

  installExtension: (extensionId: string, projectId?: string) =>
    request<{ installedIds: string[]; host: ExtensionHostSnapshot }>(
      `/api/v1/extensions/${encodeURIComponent(extensionId)}/install`,
      { method: 'POST', body: JSON.stringify({ projectId }) }
    ),

  uninstallExtension: (extensionId: string, cascade = false, projectId?: string) =>
    request<{ uninstalledIds: string[]; host: ExtensionHostSnapshot }>(
      `/api/v1/extensions/${encodeURIComponent(extensionId)}/uninstall`,
      { method: 'POST', body: JSON.stringify({ cascade, projectId }) }
    ),

  toggleExtension: (extensionId: string, enabled: boolean, projectId?: string) =>
    request<{ host: ExtensionHostSnapshot }>(
      `/api/v1/extensions/${encodeURIComponent(extensionId)}/toggle`,
      { method: 'POST', body: JSON.stringify({ enabled, projectId }) }
    ),

  activateExtension: (extensionId: string, projectId?: string) =>
    request<{ host: ExtensionHostSnapshot }>(
      `/api/v1/extensions/${encodeURIComponent(extensionId)}/activate`,
      { method: 'POST', body: JSON.stringify({ projectId }) }
    ),

  executeExtensionCommand: async (commandId: string, projectId: string, filePath?: string) => {
    try {
      const res = await request<{
        ok: boolean;
        extensionId: string;
        commandId: string;
        message: string;
        mutatedFilePath?: string;
        project?: Project;
        host: ExtensionHostSnapshot;
      }>('/api/v1/extensions/commands/execute', {
        method: 'POST',
        body: JSON.stringify({ commandId, projectId, filePath }),
      });
      if (res.project) void cacheSingleProject(res.project);
      void offlineCache.saveExtensionsHost(projectId, res.host);
      return res;
    } catch (err) {
      if (isNetworkFailure(err) && filePath && commandId.toLowerCase().includes('format')) {
        const project = await offlineFormatFile(projectId, filePath);
        const host =
          (await offlineCache.getExtensionsHost(projectId)) ??
          (await offlineCache.getExtensionsHost(undefined));
        if (host) {
          return {
            ok: true,
            extensionId: 'offline-formatter',
            commandId,
            message: `Formatted ${filePath} locally (queued in IndexedDB).`,
            mutatedFilePath: filePath,
            project,
            host,
          };
        }
      }
      throw err;
    }
  },

  getChatHistory: async (projectId: string) => {
    try {
      const res = await request<{ messages: ChatMessage[] }>(`/api/v1/projects/${projectId}/chat`);
      void offlineCache.saveChat(projectId, res.messages);
      return res;
    } catch (err) {
      if (isNetworkFailure(err)) {
        const cached = await offlineCache.getChat(projectId);
        return { messages: cached ?? [] };
      }
      throw err;
    }
  },

  sendChatMessage: (projectId: string, message: string) =>
    request<{ reply: ChatMessage; messages: ChatMessage[] }>(`/api/v1/projects/${projectId}/chat`, {
      method: 'POST',
      body: JSON.stringify({ message }),
    }),

  streamChatMessage: async (
    projectId: string,
    message: string,
    onChunk: (chunk: { token: string; provenance: AiProvenance; modelUsed: string }) => void,
    signal?: AbortSignal
  ): Promise<{ reply: ChatMessage; messages: ChatMessage[] }> => {
    const token = getStoredSessionToken();
    const isClientOffline = typeof navigator !== 'undefined' && !navigator.onLine;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-devmind-network': isClientOffline ? 'offline' : 'online',
    };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await fetch(`/api/v1/projects/${projectId}/chat/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ message }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000),
    });

    // Older servers may only expose the standard chat route. Retry only if
    // the stream route itself is unavailable, before any generation started.
    if (res.status === 405 || (res.status === 404 && res.headers.get('content-type')?.includes('text/html'))) {
      return devmindApi.sendChatMessage(projectId, message);
    }
    if (!res.ok || !res.body) {
      const detail = await res.json().catch(() => null);
      throw new Error(detail?.error || `Streaming chat failed (HTTP ${res.status})`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finalResult: { reply: ChatMessage; messages: ChatMessage[] } | null = null;

    try {
    streamLoop: while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? '';

      for (const block of blocks) {
        const line = block.trim();
        if (!line.startsWith('data:')) continue;
        const jsonStr = line.slice(5).trim();
        if (!jsonStr) continue;
        const evt = JSON.parse(jsonStr) as {
          type?: string;
          token?: string;
          provenance?: AiProvenance;
          modelUsed?: string;
          reply?: ChatMessage;
          messages?: ChatMessage[];
          error?: string;
        };
        if (evt.type === 'chunk' && typeof evt.token === 'string') {
          onChunk({
            token: evt.token,
            provenance: evt.provenance ?? 'local-rules',
            modelUsed: evt.modelUsed ?? 'local',
          });
        } else if (evt.type === 'done' && evt.reply && Array.isArray(evt.messages)) {
          finalResult = { reply: evt.reply, messages: evt.messages };
          break streamLoop;
        } else if (evt.type === 'error') {
          throw new Error(evt.error || 'Streaming AI response failed');
        }
      }
    }

    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }

    if (!finalResult) {
      throw new Error('AI stream ended before completing response.');
    }
    void offlineCache.saveChat(projectId, finalResult.messages);
    return finalResult;
  },

  getDebugAnalyses: async (projectId: string) => {
    try {
      return await request<{ analyses: DebugAnalysis[] }>(`/api/v1/projects/${projectId}/debug`);
    } catch (err) {
      if (isNetworkFailure(err)) return { analyses: [] };
      throw err;
    }
  },

  runDebugAnalysis: (projectId: string, errorLog: string) =>
    request<{ analysis: DebugAnalysis }>(`/api/v1/projects/${projectId}/debug`, {
      method: 'POST',
      body: JSON.stringify({ errorLog }),
    }),

  getLaptopProfile: () =>
    request<{ profile: LaptopHardwareProfile }>('/api/v1/ai/laptop-profile'),

  activateLaptopModel: (model: string, host?: string) =>
    request<{ session: PublicUserSession; profile: LaptopHardwareProfile }>(
      '/api/v1/ai/laptop-activate',
      {
        method: 'POST',
        body: JSON.stringify({ model, host }),
      }
    ),

  runProjectBugAudit: (projectId: string) =>
    request<{ report: ProjectBugAuditReport }>(`/api/v1/projects/${projectId}/bug-audit`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  listTasks: async (projectId?: string) => {
    try {
      const res = await request<{ tasks: AgentTask[] }>(
        projectId
          ? `/api/v1/agent/tasks?projectId=${encodeURIComponent(projectId)}`
          : '/api/v1/agent/tasks'
      );
      void cacheTasks(res.tasks);
      return res;
    } catch (err) {
      if (isNetworkFailure(err)) {
        const cached = await getCachedTasks(projectId);
        return { tasks: cached };
      }
      throw err;
    }
  },

  createAgentTask: (body: {
    projectId: string;
    title: string;
    description: string;
    executionMode?: 'approval' | 'direct';
    priority?: TaskPriority;
  }) =>
    request<{ task: AgentTask; project: Project }>('/api/v1/agent/tasks', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateTaskPriority: async (taskId: string, priority: TaskPriority) => {
    try {
      const res = await request<{ task: AgentTask }>(`/api/v1/agent/tasks/${taskId}/priority`, {
        method: 'PATCH',
        body: JSON.stringify({ priority }),
      });
      void cacheTasks([res.task]);
      return res;
    } catch (err) {
      if (isNetworkFailure(err)) {
        const task = await offlineUpdateTaskPriority(taskId, priority);
        return { task };
      }
      throw err;
    }
  },

  decideApproval: (approvalId: string, decision: 'approve' | 'reject') =>
    request<{ task: AgentTask; project: Project; securityFindings: SecurityFinding[] }>(
      `/api/v1/approvals/${approvalId}/decision`,
      { method: 'POST', body: JSON.stringify({ decision }) }
    ),

  rollbackTask: (taskId: string) =>
    request<{ task: AgentTask; project: Project; securityFindings: SecurityFinding[] }>(
      `/api/v1/agent/tasks/${taskId}/rollback`,
      { method: 'POST' }
    ),

  cancelTask: (taskId: string) =>
    request<{ task: AgentTask }>(`/api/v1/agent/tasks/${taskId}/cancel`, { method: 'POST' }),

  getPolicies: async () => {
    try {
      const res = await request<{ policies: PermissionPolicyRule[]; presets: ProviderPreset[] }>(
        '/api/v1/policies'
      );
      void offlineCache.savePolicies(res.policies);
      void offlineCache.savePresets(res.presets);
      return res;
    } catch (err) {
      if (isNetworkFailure(err)) {
        const [policies, presets] = await Promise.all([
          offlineCache.getPolicies(),
          offlineCache.getPresets(),
        ]);
        return { policies: policies ?? [], presets: presets ?? [] };
      }
      throw err;
    }
  },

  updatePolicy: (actionType: string, level: PermissionLevel) =>
    request<{ policies: PermissionPolicyRule[] }>(`/api/v1/policies/${actionType}`, {
      method: 'PUT',
      body: JSON.stringify({ level }),
    }),

  getUsage: async () => {
    try {
      const res = await request<{ usage: UsageLedger; presets: ProviderPreset[] }>(
        '/api/v1/billing/usage'
      );
      void offlineCache.saveUsage(res.usage);
      return res;
    } catch (err) {
      if (isNetworkFailure(err)) {
        const [usage, presets] = await Promise.all([
          offlineCache.getUsage(),
          offlineCache.getPresets(),
        ]);
        if (usage) return { usage, presets: presets ?? [] };
      }
      throw err;
    }
  },

  updateBudget: (monthlyBudgetUsd: number, monthlyTokenLimit: number) =>
    request<{ usage: UsageLedger }>('/api/v1/billing/budget', {
      method: 'PUT',
      body: JSON.stringify({ monthlyBudgetUsd, monthlyTokenLimit }),
    }),

  getAuditLogs: async () => {
    try {
      const res = await request<{ auditLogs: AuditLogEntry[] }>('/api/v1/audit');
      void offlineCache.saveAuditLogs(res.auditLogs);
      return res;
    } catch (err) {
      if (isNetworkFailure(err)) {
        const auditLogs = await offlineCache.getAuditLogs();
        return { auditLogs: auditLogs ?? [] };
      }
      throw err;
    }
  },

  // GitHub Integration (OAuth / PAT, Link Remote, Pull, Granular Staged Push)
  getGitHubStatus: () => request<{ status: GitHubAccountStatus }>('/api/v1/github/status'),

  getGitHubOAuthUrl: (origin?: string) =>
    request<{ url: string }>(
      origin
        ? `/api/v1/github/oauth/url?origin=${encodeURIComponent(origin)}`
        : '/api/v1/github/oauth/url'
    ),

  connectGitHubToken: (accessToken: string) =>
    request<{ status: GitHubAccountStatus }>('/api/v1/github/token', {
      method: 'POST',
      body: JSON.stringify({ accessToken }),
    }),

  disconnectGitHub: () =>
    request<{ status: GitHubAccountStatus }>('/api/v1/github/token', { method: 'DELETE' }),

  linkGitHubRepo: async (projectId: string, body: { repo: string; branch?: string }) => {
    const res = await request<{
      project: Project;
      remote: GitHubRemoteConfig;
      commits: GitHubCommitInfo[];
    }>(`/api/v1/projects/${projectId}/github/link`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    void cacheSingleProject(res.project);
    return res;
  },

  unlinkGitHubRepo: async (projectId: string) => {
    const res = await request<{ project: Project }>(`/api/v1/projects/${projectId}/github/link`, {
      method: 'DELETE',
    });
    void cacheSingleProject(res.project);
    return res;
  },

  listGitHubCommits: (projectId: string) =>
    request<{ commits: GitHubCommitInfo[] }>(`/api/v1/projects/${projectId}/github/commits`),

  pullGitHubRepo: async (projectId: string) => {
    const res = await request<{
      project: Project;
      result: GitHubSyncResult;
      commits: GitHubCommitInfo[];
    }>(`/api/v1/projects/${projectId}/github/pull`, {
      method: 'POST',
    });
    void cacheSingleProject(res.project);
    return res;
  },

  pushStagedGitHubFiles: async (
    projectId: string,
    body: { stagedPaths: string[]; commitMessage: string }
  ) => {
    const res = await request<{
      project: Project;
      result: GitHubSyncResult;
      commits: GitHubCommitInfo[];
    }>(`/api/v1/projects/${projectId}/github/push`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    void cacheSingleProject(res.project);
    return res;
  },

  // Integrated Terminal Runner & Persistent System Shell Sessions
  listTerminalProfiles: () =>
    request<{
      profiles: Array<{ id: string; label: string; executable: string; isDefault: boolean }>;
    }>('/api/v1/terminal/profiles'),

  listTerminalSessions: () =>
    request<{
      sessions: Array<{
        id: string;
        title: string;
        profileId: string;
        shellLabel: string;
        cwd: string;
        projectId?: string;
        pid: number | null;
        status: 'running' | 'exited';
        exitCode: number | null;
        createdAt: string;
      }>;
    }>('/api/v1/terminal/sessions'),

  createTerminalSession: (params: { profileId?: string; projectId?: string; cwd?: string; title?: string }) =>
    request<{
      session: {
        id: string;
        title: string;
        profileId: string;
        shellLabel: string;
        cwd: string;
        projectId?: string;
        pid: number | null;
        status: 'running' | 'exited';
        exitCode: number | null;
        createdAt: string;
      };
    }>('/api/v1/terminal/sessions', {
      method: 'POST',
      body: JSON.stringify(params),
    }),

  writeTerminalInput: (sessionId: string, input: string, isCommandLine = true) =>
    request<{ ok: boolean }>(`/api/v1/terminal/sessions/${sessionId}/input`, {
      method: 'POST',
      body: JSON.stringify({ input, isCommandLine }),
    }),

  resizeTerminal: (id: string, cols: number, rows: number) =>
    request<{ ok: boolean }>(`/api/v1/terminal/sessions/${id}/resize`, {
      method: 'POST', body: JSON.stringify({ cols, rows }),
    }),

  interruptTerminalSession: (sessionId: string) =>
    request<{ ok: boolean }>(`/api/v1/terminal/sessions/${sessionId}/interrupt`, {
      method: 'POST',
    }),

  killTerminalSession: (sessionId: string) =>
    request<{ ok: boolean }>(`/api/v1/terminal/sessions/${sessionId}`, {
      method: 'DELETE',
    }),

  getTerminalStreamUrl: (sessionId: string) => {
    const token = getStoredSessionToken() || '';
    return `/api/v1/terminal/sessions/${sessionId}/stream?token=${encodeURIComponent(token)}`;
  },

  executeTerminal: async (params: {
    command: string;
    projectId?: string;
    cwd?: string;
  }): Promise<{
    command: string;
    cwd: string;
    stdout: string;
    stderr: string;
    exitCode: number;
    durationMs: number;
    timestamp: string;
  }> => {
    return request('/api/v1/terminal/exec', {
      method: 'POST',
      body: JSON.stringify(params),
    });
  },

  // Open VSX Live Marketplace Search (Real VS Code Extensions)
  searchOpenVsxMarketplace: async (
    query: string,
    size = 20
  ): Promise<{
    total: number;
    extensions: Array<{
      id: string;
      namespace: string;
      name: string;
      displayName: string;
      description: string;
      version: string;
      publisher: string;
      downloadCount: number;
      averageRating: number;
      reviewCount: number;
      iconUrl: string | null;
      repository: string | null;
      homepage: string | null;
      categories: string[];
    }>;
  }> => {
    return request(
      `/api/v1/extensions/marketplace/search?query=${encodeURIComponent(query)}&size=${size}`
    );
  },
};
