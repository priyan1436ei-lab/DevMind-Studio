import 'dotenv/config';
import express from 'express';
import type http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { exec } from 'node:child_process';
import { store, type RealtimeSyncEvent } from './server/agentOrchestrator.ts';
import { githubService, parseGitHubRepoInput } from './server/githubIntegration.ts';
import { LLM_PROVIDER_PRESETS, resolveProviderConfig } from './server/modelGateway.ts';
import { evaluatePolicy } from './server/policyEngine.ts';
import { hybridSearchRepository } from './server/repoBrain.ts';
import {
  assertSafeWorkspacePath,
  isAllowedTerminalDirectory,
  isDangerousTerminalCommand,
  sanitizeJsonPrototype,
  sanitizeTerminalEnv,
} from './server/securityEngine.ts';
import {
  getAvailableShellProfiles,
  TerminalManager,
  type ShellProfileId,
} from './server/terminalManager.ts';
import type { AiRoutingMode, TaskPriority } from './src/types/devmind.ts';
import type { HybridAiExecutionContext } from './server/aiRouter.ts';
import {
  supabaseAuthMiddleware,
  verifySupabaseToken,
  upsertUserProfile,
  upsertDeviceSession,
  logAuditToSupabase,
  isSupabaseConfigured,
  configureSupabaseRuntime,
} from './server/supabaseAdmin.ts';

function extractBearerToken(req: express.Request): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function createSlidingWindowRateLimiter(maxHits: number, windowMs: number): express.RequestHandler {
  const buckets = new Map<string, number[]>();
  return (req, res, next) => {
    const now = Date.now();
    const key = `${req.ip || 'local'}:${req.baseUrl}${req.path}`;
    const recent = (buckets.get(key) ?? []).filter((ts) => now - ts < windowMs);
    if (recent.length >= maxHits) {
      return res.status(429).json({
        error: 'Too many requests in a short window. Please wait a moment and try again.',
      });
    }
    recent.push(now);
    buckets.set(key, recent);
    if (buckets.size > 500) {
      for (const [k, list] of buckets.entries()) {
        if (list.every((ts) => now - ts >= windowMs)) buckets.delete(k);
      }
    }
    next();
  };
}

function getSessionAiContext(req: express.Request): HybridAiExecutionContext {
  const token = extractBearerToken(req);
  const session = store.getSessionByToken(token);
  const clientOffline =
    String(req.headers['x-devmind-network'] || '').toLowerCase() === 'offline' ||
    Boolean(req.body?.clientOffline);
  return store.buildAiContext(session, clientOffline);
}

function getLocalWorkspaceFileTarget(projectId: string, filePath: string): string | null {
  const project = store.getProject(projectId);
  if (!project.isLocalWorkspace || !project.localPath || !fs.existsSync(project.localPath)) {
    return null;
  }

  const root = fs.realpathSync(project.localPath);
  if (!fs.statSync(root).isDirectory()) return null;
  const target = path.resolve(root, ...filePath.split('/'));
  const relative = path.relative(root, target);
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error('Workspace file path resolves outside the selected local directory.');
  }

  const segments = relative.split(path.sep);
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index]);
    if (!fs.existsSync(current)) continue;
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) {
      throw new Error('Workspace file operations cannot follow symbolic links.');
    }
    if (index < segments.length - 1 && !stat.isDirectory()) {
      throw new Error('Workspace path parent is not a directory.');
    }
    if (index === segments.length - 1 && stat.isDirectory()) {
      throw new Error('Workspace file path points to a directory.');
    }
  }
  return target;
}

function writeLocalWorkspaceFile(projectId: string, filePath: string, content: string): void {
  const target = getLocalWorkspaceFileTarget(projectId, filePath);
  if (!target) return;

  fs.mkdirSync(path.dirname(target), { recursive: true });
  const verifiedTarget = getLocalWorkspaceFileTarget(projectId, filePath);
  if (verifiedTarget !== target) {
    throw new Error('Selected local workspace changed while saving the file.');
  }

  const temporaryPath = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, content, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(temporaryPath, target);
  } finally {
    if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
  }
}

function deleteLocalWorkspaceFile(projectId: string, filePath: string): void {
  const target = getLocalWorkspaceFileTarget(projectId, filePath);
  if (target && fs.existsSync(target)) {
    fs.unlinkSync(target);
  }
}

export function flushServerState(): void {
  store.flushToDisk();
}

export interface StartServerOptions {
  port?: number;
  host?: string;
  distDir?: string;
  dataDir?: string;
}

export async function startServer(
  options?: StartServerOptions
): Promise<{ server: http.Server; port: number }> {
  if (options?.dataDir) {
    store.reconfigureDataDir(options.dataDir);
  }

  const app = express();
  const PORT = Number(options?.port ?? process.env.PORT ?? 3000);
  const HOST = options?.host || process.env.HOST || '127.0.0.1';
  const activeSseResponses = new Set<express.Response>();
  const terminalManager = new TerminalManager();

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader(
      'Content-Security-Policy',
      "frame-ancestors 'none'; base-uri 'self'; object-src 'none'"
    );

    // Block cross-origin browser requests to local API routes (DNS-rebinding / CSRF protection)
    const originHeader = req.headers.origin;
    if (req.path.startsWith('/api/') && typeof originHeader === 'string' && originHeader !== 'null') {
      try {
        const originHost = new URL(originHeader).hostname.toLowerCase();
        const requestHost = String(req.headers.host || '').split(':')[0].toLowerCase();
        const isLocalOrigin = originHost === 'localhost' || originHost === '127.0.0.1';
        if (!isLocalOrigin && originHost !== requestHost) {
          return res.status(403).json({ error: 'Cross-origin API request rejected.' });
        }
      } catch {
        return res.status(403).json({ error: 'Invalid request Origin header.' });
      }
    }
    next();
  });

  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ limit: '50mb', extended: true }));
  app.use((req, _res, next) => {
    if (req.body && typeof req.body === 'object') {
      req.body = sanitizeJsonPrototype(req.body);
    }
    next();
  });
  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (err instanceof SyntaxError && 'body' in (err as object)) {
        return res.status(400).json({ error: 'Malformed JSON request payload.' });
      }
      const errObj = err as { type?: string; status?: number; statusCode?: number } | null;
      if (errObj && (errObj.type === 'entity.too.large' || errObj.status === 413 || errObj.statusCode === 413)) {
        return res.status(413).json({
          error:
            'Workspace payload exceeds 50 MB server limit. Please exclude virtual environments (.venv / venv), build outputs, or click "Auto-Trim Largest Files".',
        });
      }
      next(err);
    }
  );

  // Supabase auth enrichment (non-blocking — adds req.supabaseUser when token present)
  app.use(supabaseAuthMiddleware);

  // Health & Provider Presets
  app.get('/api/v1/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'devmind-studio-core',
      timestamp: new Date().toISOString(),
      supabase: isSupabaseConfigured() ? 'connected' : 'not_configured',
    });
  });

  app.get('/api/v1/providers', (_req, res) => {
    res.json({ presets: LLM_PROVIDER_PRESETS });
  });

  const authRateLimiter = createSlidingWindowRateLimiter(30, 60_000);
  const keyboardLimiter = createSlidingWindowRateLimiter(1200, 60_000);
  const terminalRateLimiter = createSlidingWindowRateLimiter(45, 60_000);
  app.use('/api/v1/auth/login', authRateLimiter);
  app.use('/api/v1/auth/test-llm', authRateLimiter);
  app.use('/api/v1/auth/models', authRateLimiter);
  app.use('/api/v1/local-profiles', authRateLimiter);

  // Require valid authenticated session for protected workspace API routes
  const requireSession: express.RequestHandler = (req, res, next) => {
    const token = extractBearerToken(req);
    const storeSession = store.getSessionByToken(token);
    const supabaseUser = (req as express.Request & { supabaseUser?: unknown }).supabaseUser;
    if (!storeSession && !supabaseUser) {
      return res.status(401).json({ error: 'Session required. Please sign in to access the workspace.' });
    }
    next();
  };

  // ── Supabase Auth endpoints ────────────────────────────────────────────────
  app.post('/api/v1/auth/supabase/config', requireSession, (req, res) => {
    try {
      const url = String(req.body?.supabaseUrl ?? '').trim();
      const anonKey = String(req.body?.supabaseAnonKey ?? '').trim();
      configureSupabaseRuntime({ url, anonKey });
      res.json({ ok: true, supabase: isSupabaseConfigured() ? 'connected' : 'not_configured' });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid Supabase configuration.' });
    }
  });

  app.post('/api/v1/auth/supabase/verify', authRateLimiter, async (req, res) => {
    try {
      const accessToken = String(req.body?.accessToken ?? '').trim();
      if (!accessToken) {
        return res.status(400).json({ error: 'accessToken is required.' });
      }
      if (!isSupabaseConfigured()) {
        return res.status(503).json({ error: 'Supabase is not configured on this server.' });
      }
      const user = await verifySupabaseToken(accessToken);
      if (!user) {
        return res.status(401).json({ error: 'Invalid or expired Supabase token.' });
      }

      // Upsert user profile & device session in Supabase DB
      await Promise.allSettled([
        upsertUserProfile({
          userId: user.id,
          displayName: user.displayName ?? user.email?.split('@')[0] ?? 'Developer',
          email: user.email,
        }),
        upsertDeviceSession({
          userId: user.id,
          deviceName: String(req.body?.deviceName ?? 'Desktop'),
          platform: String(req.body?.platform ?? 'windows'),
        }),
      ]);

      // Create a DevMind backend session for this Supabase user
      const preset = LLM_PROVIDER_PRESETS[0];
      const created = store.createSession({
        displayName: user.displayName ?? user.email?.split('@')[0] ?? 'Developer',
        email: user.email ?? 'dev@workspace.local',
        authMode: 'hybrid',
        llm: {
          provider: preset.id,
          baseUrl: preset.defaultBaseUrl,
          model: preset.defaultModel,
          apiKey: '',
          configured: false,
        },
      });

      await logAuditToSupabase({
        userId: user.id,
        eventType: 'SUPABASE_LOGIN',
        resourceType: 'session',
        resourceId: created.token,
        summary: `Supabase auth verified for ${user.email ?? user.id}`,
      });

      res.json({ ...created, supabaseUser: user });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Supabase auth failed.' });
    }
  });

  // Real-Time Server-Sent Events Sync Stream (authenticated via Bearer header or ?token=)
  app.get('/api/v1/events', (req, res) => {
    const queryToken = typeof req.query.token === 'string' ? req.query.token.trim() : null;
    const token = extractBearerToken(req) || queryToken;
    if (!store.getSessionByToken(token)) {
      return res.status(401).json({ error: 'Authenticated session required for event stream.' });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    activeSseResponses.add(res);

    const sendEvent = (evt: RealtimeSyncEvent) => {
      res.write(`data: ${JSON.stringify(evt)}\n\n`);
    };

    res.write(`data: ${JSON.stringify({ type: 'connected', timestamp: new Date().toISOString() })}\n\n`);
    store.events.on('sync', sendEvent);

    const keepAlive = setInterval(() => {
      res.write(`: heartbeat\n\n`);
    }, 25000);

    req.on('close', () => {
      clearInterval(keepAlive);
      activeSseResponses.delete(res);
      store.events.off('sync', sendEvent);
    });
  });

  // Auth & User-Provided BYOK LLM Session Management
  app.post('/api/v1/auth/test-llm', async (req, res) => {
    try {
      const { provider, baseUrl, model, apiKey } = req.body ?? {};
      const token = extractBearerToken(req);
      const activeSession = store.getSessionByToken(token);
      const config = resolveProviderConfig({ provider, baseUrl, model, apiKey }, activeSession?.llm);
      const result = await store.gateway.testConnection(config);
      res.json(result);
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Endpoint verification failed',
      });
    }
  });

  app.post('/api/v1/auth/models', async (req, res) => {
    try {
      const { provider, baseUrl, model, apiKey } = req.body ?? {};
      const active = store.getSessionByToken(extractBearerToken(req));
      const config = resolveProviderConfig({ provider, baseUrl, model, apiKey }, active?.llm);
      const models = await store.gateway.listModels(config);
      res.json({ models });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Could not discover models. Enter a model ID manually.' });
    }
  });

  app.post('/api/v1/auth/login', async (req, res) => {
    try {
      const { displayName, email, provider, baseUrl, model, apiKey, localWorkspaceOnly } = req.body ?? {};
      const preset =
        LLM_PROVIDER_PRESETS.find((p) => p.id === provider) ?? LLM_PROVIDER_PRESETS[0];

      // Verify the exact configuration that the agent will use before calling it connected.
      // Local workspace entry remains available without credentials or network access.
      const llm = localWorkspaceOnly
        ? { provider: preset.id, baseUrl: preset.defaultBaseUrl, model: preset.defaultModel,
            apiKey: '', configured: false }
        : resolveProviderConfig({ provider, baseUrl, model, apiKey });
      if (llm.configured) await store.gateway.testConnection(llm);

      const created = store.createSession({
        displayName: String(displayName || 'Developer'),
        email: String(email || 'developer@workspace.local'),
        llm,
      });
      res.status(201).json(created);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Sign-in failed' });
    }
  });

  app.get('/api/v1/auth/session', (req, res) => {
    const token = extractBearerToken(req);
    const rec = store.getSessionByToken(token);
    if (!rec) {
      return res.status(401).json({ error: 'Not authenticated' });
    }
    res.json({ session: store.toPublicSession(rec) });
  });

  app.put('/api/v1/auth/llm-config', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token) return res.status(401).json({ error: 'Not authenticated' });
      const { provider, baseUrl, model, apiKey, clearKey } = req.body ?? {};
      if (clearKey) {
        const session = store.clearSessionLlm(token);
        return res.json({ session });
      }
      const active = store.getSessionByToken(token);
      if (!active) return res.status(401).json({ error: 'Session expired. Sign in again.' });
      const config = resolveProviderConfig({ provider, baseUrl, model, apiKey }, active.llm);
      await store.gateway.testConnection(config);
      const session = store.updateSessionLlm(token, config);
      res.json({ session });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to update endpoint configuration' });
    }
  });

  // Local Offline-First Profile Management (works with zero internet)
  app.get('/api/v1/local-profiles', (_req, res) => {
    res.json({ profiles: store.localProfiles.listProfiles() });
  });

  app.post('/api/v1/local-profiles', (req, res) => {
    try {
      const { displayName, email, passcode, linkedCloudUid, linkedCloudEmail, autoUnlock } =
        req.body ?? {};
      const profile = store.localProfiles.createProfile({
        displayName: String(displayName || ''),
        email: typeof email === 'string' ? email : undefined,
        passcode: typeof passcode === 'string' ? passcode : undefined,
        linkedCloudUid: typeof linkedCloudUid === 'string' ? linkedCloudUid : undefined,
        linkedCloudEmail: typeof linkedCloudEmail === 'string' ? linkedCloudEmail : undefined,
      });

      if (autoUnlock === false) {
        return res.status(201).json({ profile });
      }

      const preset = LLM_PROVIDER_PRESETS[0];
      const created = store.createSession({
        displayName: profile.displayName,
        email: profile.email,
        authMode: profile.linkedCloudUid ? 'hybrid' : 'local',
        localProfileId: profile.id,
        linkedCloudUid: profile.linkedCloudUid,
        llm: {
          provider: preset.id,
          baseUrl: preset.defaultBaseUrl,
          model: preset.defaultModel,
          apiKey: '',
          configured: false,
        },
      });
      res.status(201).json({ profile, ...created });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create local profile' });
    }
  });

  app.post('/api/v1/local-profiles/:id/unlock', (req, res) => {
    try {
      const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode : undefined;
      const profile = store.localProfiles.verifyAndTouchProfile(req.params.id, passcode);
      const preset = LLM_PROVIDER_PRESETS[0];
      const created = store.createSession({
        displayName: profile.displayName,
        email: profile.email,
        authMode: profile.linkedCloudUid ? 'hybrid' : 'local',
        localProfileId: profile.id,
        linkedCloudUid: profile.linkedCloudUid,
        llm: {
          provider: preset.id,
          baseUrl: preset.defaultBaseUrl,
          model: preset.defaultModel,
          apiKey: '',
          configured: false,
        },
      });
      res.status(200).json({ profile, ...created });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to unlock local profile';
      const status = msg.toLowerCase().includes('not found') ? 404 : 401;
      res.status(status).json({ error: msg });
    }
  });

  app.post('/api/v1/auth/logout', (req, res) => {
    const token = extractBearerToken(req);
    if (token) store.deleteSession(token);
    res.json({ ok: true });
  });

  app.patch('/api/v1/local-profiles/:id/link-cloud', requireSession, (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token) return res.status(401).json({ error: 'Not authenticated' });
      const cloudUid = typeof req.body?.cloudUid === 'string' ? req.body.cloudUid : null;
      const cloudEmail = typeof req.body?.cloudEmail === 'string' ? req.body.cloudEmail : null;
      const profile = store.localProfiles.linkCloudAccount(req.params.id, cloudUid, cloudEmail);
      const session = store.linkSessionCloud(token, cloudUid, cloudEmail);
      res.json({ profile, session });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to link cloud account' });
    }
  });

  app.delete('/api/v1/local-profiles/:id', requireSession, (req, res) => {
    let deleted: boolean;
    try {
      deleted = store.localProfiles.deleteProfile(req.params.id);
    } catch {
      return res.status(500).json({ error: 'Could not save local profiles. Check disk space and folder permissions.' });
    }
    if (!deleted) {
      return res.status(404).json({ error: 'Local profile not found.' });
    }
    res.json({ ok: true, profiles: store.localProfiles.listProfiles() });
  });

  // Local AI (Ollama) Detection & Hybrid AI Routing Controls
  app.get('/api/v1/ai/local/status', requireSession, async (req, res) => {
    try {
      const token = extractBearerToken(req);
      const session = store.getSessionByToken(token);
      const queryHost = typeof req.query.host === 'string' && req.query.host.trim()
        ? req.query.host.trim()
        : session?.localAi.host || store.defaultLocalAi.host;
      const status = await store.aiRouter.ollama.getStatus(queryHost);
      res.json({ status });
    } catch (err) {
      res.status(400).json({
        status: {
          available: false,
          host: String(req.query.host || store.defaultLocalAi.host),
          models: [],
          checkedAt: new Date().toISOString(),
          error: err instanceof Error ? err.message : 'Failed to probe Ollama runtime',
        },
      });
    }
  });

  app.put('/api/v1/ai/routing', requireSession, (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token) return res.status(401).json({ error: 'Not authenticated' });
      const { aiRoutingMode, localAi } = req.body ?? {};
      const validMode: AiRoutingMode | undefined =
        aiRoutingMode === 'auto' || aiRoutingMode === 'online' || aiRoutingMode === 'local'
          ? aiRoutingMode
          : undefined;
      const session = store.updateAiRouting(token, {
        aiRoutingMode: validMode,
        localAi: localAi && typeof localAi === 'object' ? localAi : undefined,
      });
      res.json({ session });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to update AI routing' });
    }
  });

  // Laptop Hardware-Adaptive Local LLM Profiler & One-Click Model Activation
  app.get('/api/v1/ai/laptop-profile', requireSession, async (req, res) => {
    try {
      const profile = await store.getLaptopHardwareProfile(getSessionAiContext(req));
      res.json({ profile });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to inspect laptop hardware profile.' });
    }
  });

  app.post('/api/v1/ai/laptop-activate', requireSession, async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token) return res.status(401).json({ error: 'Not authenticated' });
      const model = String(req.body?.model || '').trim() || 'qwen2.5-coder:1.5b';
      const host = typeof req.body?.host === 'string' && req.body.host.trim() ? req.body.host.trim() : undefined;
      const probe = await store.getLaptopHardwareProfile(getSessionAiContext(req));
      const session = store.updateAiRouting(token, {
        aiRoutingMode: probe.ollamaAvailable ? 'local' : 'auto',
        localAi: {
          enabled: true,
          model,
          ...(host ? { host } : {}),
        },
      });
      const profile = await store.getLaptopHardwareProfile(getSessionAiContext(req));
      res.json({ session, profile });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to activate laptop local model.' });
    }
  });

  app.get('/api/v1/terminal/sessions/:id/stream', (req, res) => {
    const queryToken = typeof req.query.token === 'string' ? req.query.token.trim() : null;
    const token = extractBearerToken(req) || queryToken;
    if (!store.getSessionByToken(token)) {
      return res.status(401).json({ error: 'Authenticated session required for terminal stream.' });
    }

    let rec;
    try {
      rec = terminalManager.getSession(req.params.id);
    } catch {
      return res.status(404).json({ error: 'Terminal session not found.' });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    activeSseResponses.add(res);

    if (rec.scrollback) {
      res.write(`data: ${JSON.stringify({ type: 'replay', chunk: rec.scrollback, status: rec.status })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ type: 'ready', status: rec.status })}\n\n`);
    }

    const onData = (evt: { type: string; chunk?: string; exitCode?: number }) => {
      res.write(`data: ${JSON.stringify(evt)}\n\n`);
    };
    rec.events.on('data', onData);

    const keepAlive = setInterval(() => {
      res.write(': heartbeat\n\n');
    }, 25000);

    req.on('close', () => {
      clearInterval(keepAlive);
      activeSseResponses.delete(res);
      rec.events.off('data', onData);
    });
  });

  app.use('/api/v1/projects', requireSession);
  app.use('/api/v1/extensions', requireSession);
  app.use('/api/v1/agent', requireSession);
  app.use('/api/v1/approvals', requireSession);
  app.use('/api/v1/policies', requireSession);
  app.use('/api/v1/billing', requireSession);
  app.use('/api/v1/audit', requireSession);
  app.use('/api/v1/terminal', requireSession);

  // Projects & Repository Brain
  app.get('/api/v1/projects', (_req, res) => {
    res.json({ projects: store.listProjects() });
  });

  app.post('/api/v1/projects', (req, res) => {
    try {
      const { name, description, localPath, isLocalWorkspace, files } = req.body ?? {};
      if (!name || typeof name !== 'string' || !Array.isArray(files) || files.length === 0) {
        return res.status(400).json({ error: 'Project name and at least one file are required.' });
      }
      if (isLocalWorkspace === true) {
        if (typeof localPath !== 'string' || !localPath.trim() || !fs.existsSync(localPath.trim())) {
          return res.status(400).json({ error: 'The selected local workspace directory is unavailable.' });
        }
        if (!fs.statSync(localPath.trim()).isDirectory()) {
          return res.status(400).json({ error: 'The selected local workspace path is not a directory.' });
        }
      }
      const sanitizedFiles = files.map((f: { path?: unknown; content?: unknown }) => ({
        path: assertSafeWorkspacePath(String(f?.path ?? '')),
        content: typeof f?.content === 'string' ? f.content : '',
      }));
      const project = store.createProject({
        name: name.trim(),
        description: typeof description === 'string' ? description.trim() : undefined,
        localPath: typeof localPath === 'string' ? localPath.trim() : undefined,
        isLocalWorkspace: isLocalWorkspace === true,
        files: sanitizedFiles,
      });
      res.status(201).json({ project });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create project' });
    }
  });

  app.post('/api/v1/projects/:id/index', (req, res) => {
    try {
      const project = store.reindexProject(req.params.id);
      res.json({ project });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Project not found' });
    }
  });

  app.put('/api/v1/projects/:id/files', (req, res) => {
    try {
      const { path: filePath, content } = req.body ?? {};
      if (typeof filePath !== 'string' || typeof content !== 'string') {
        return res.status(400).json({ error: 'File path and content strings are required.' });
      }
      const safePath = assertSafeWorkspacePath(filePath);
      const policy = evaluatePolicy('read_files', store.policies, [safePath]);
      if (policy.blocked) {
        store.gateway.recordUnauthorizedBlock();
        return res.status(403).json({ error: policy.reason });
      }
      writeLocalWorkspaceFile(req.params.id, safePath, content);
      const project = store.upsertFile(req.params.id, safePath, content);
      res.json({ project });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to update file' });
    }
  });

  app.delete('/api/v1/projects/:id/files', (req, res) => {
    try {
      const filePath = String(req.body?.path || req.query.path || '');
      if (!filePath) {
        return res.status(400).json({ error: 'File path is required.' });
      }
      const safePath = assertSafeWorkspacePath(filePath);
      const projectBeforeDelete = store.getProject(req.params.id);
      if (!projectBeforeDelete.files.some((file) => file.path === safePath)) {
        return res.status(400).json({ error: `File not found: ${safePath}` });
      }
      const policy = evaluatePolicy('read_files', store.policies, [safePath]);
      if (policy.blocked) {
        store.gateway.recordUnauthorizedBlock();
        return res.status(403).json({ error: policy.reason });
      }
      deleteLocalWorkspaceFile(req.params.id, safePath);
      const project = store.deleteFile(req.params.id, safePath);
      res.json({ project });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to delete file' });
    }
  });

  app.delete('/api/v1/projects/:id', (req, res) => {
    try {
      store.deleteProject(req.params.id);
      res.json({ ok: true, projects: store.listProjects() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to delete project' });
    }
  });

  app.get('/api/v1/projects/:id/architecture', (req, res) => {
    try {
      const project = store.getProject(req.params.id);
      res.json({ architecture: project.architecture });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Project not found' });
    }
  });

  app.post('/api/v1/projects/:id/search', (req, res) => {
    try {
      const project = store.getProject(req.params.id);
      const query = String(req.body?.query ?? '');
      const hits = hybridSearchRepository(query, project.chunks, project.architecture.edges, 12);
      res.json({ hits });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Search failed' });
    }
  });

  // Security Center
  app.get('/api/v1/projects/:id/security', (req, res) => {
    try {
      const findings = store.getSecurityFindings(req.params.id);
      res.json({ findings });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Security scan failed' });
    }
  });

  // Extensions Marketplace & Runtime Host
  app.get('/api/v1/extensions', (req, res) => {
    try {
      const projectId = req.query.projectId ? String(req.query.projectId) : undefined;
      const snapshot = store.getExtensionsSnapshot(projectId);
      res.json({ host: snapshot });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load extensions' });
    }
  });

  app.post('/api/v1/extensions/:id/install', (req, res) => {
    try {
      const projectId = req.body?.projectId ? String(req.body.projectId) : undefined;
      const result = store.installExtension(req.params.id, projectId);
      res.json({ installedIds: result.installedIds, host: result.snapshot });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Extension installation failed' });
    }
  });

  app.post('/api/v1/extensions/:id/uninstall', (req, res) => {
    try {
      const cascade = Boolean(req.body?.cascade);
      const projectId = req.body?.projectId ? String(req.body.projectId) : undefined;
      const result = store.uninstallExtension(req.params.id, cascade, projectId);
      res.json({ uninstalledIds: result.uninstalledIds, host: result.snapshot });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Extension uninstall failed' });
    }
  });

  app.post('/api/v1/extensions/:id/toggle', (req, res) => {
    try {
      const enabled = Boolean(req.body?.enabled);
      const projectId = req.body?.projectId ? String(req.body.projectId) : undefined;
      const snapshot = store.toggleExtension(req.params.id, enabled, projectId);
      res.json({ host: snapshot });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to toggle extension' });
    }
  });

  app.post('/api/v1/extensions/:id/activate', (req, res) => {
    try {
      const projectId = req.body?.projectId ? String(req.body.projectId) : undefined;
      const snapshot = store.activateExtension(req.params.id, projectId);
      res.json({ host: snapshot });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to activate extension' });
    }
  });

  app.post('/api/v1/extensions/commands/execute', (req, res) => {
    try {
      const { commandId, projectId, filePath } = req.body ?? {};
      if (typeof commandId !== 'string' || typeof projectId !== 'string') {
        return res.status(400).json({ error: 'commandId and projectId are required.' });
      }
      const result = store.executeExtensionCommand(
        commandId,
        projectId,
        typeof filePath === 'string' ? filePath : undefined
      );
      res.json({
        ok: result.ok,
        extensionId: result.extensionId,
        commandId: result.commandId,
        message: result.message,
        mutatedFilePath: result.mutatedFilePath,
        project: result.project,
        host: result.snapshot,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Command execution failed' });
    }
  });

  // Open VSX Live Marketplace API (Real-world VS Code Extensions search & discovery)
  app.get('/api/v1/extensions/marketplace/search', async (req, res) => {
    try {
      const query = typeof req.query.query === 'string' ? req.query.query.trim() : '';
      const size = typeof req.query.size === 'string' ? Math.min(parseInt(req.query.size, 10) || 20, 50) : 20;
      const offset = typeof req.query.offset === 'string' ? parseInt(req.query.offset, 10) || 0 : 0;

      const openVsxUrl = `https://open-vsx.org/api/-/search?query=${encodeURIComponent(query)}&size=${size}&offset=${offset}`;
      const response = await fetch(openVsxUrl, {
        headers: {
          'User-Agent': 'DevMind-Studio/2.2 (VSCode-Compatible-Client)',
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(10000),
      });

      if (!response.ok) {
        return res.status(502).json({ error: `Open VSX Registry returned status ${response.status}` });
      }

      const data = (await response.json()) as {
        totalSize?: number;
        extensions?: Array<{
          namespace: string;
          name: string;
          displayName?: string;
          description?: string;
          version: string;
          downloadCount?: number;
          averageRating?: number;
          reviewCount?: number;
          files?: { icon?: string };
          repository?: string;
          homepage?: string;
          categories?: string[];
        }>;
      };

      res.json({
        total: data.totalSize || 0,
        extensions: (data.extensions || []).map((ext) => ({
          id: `${ext.namespace}.${ext.name}`,
          namespace: ext.namespace,
          name: ext.name,
          displayName: ext.displayName || ext.name,
          description: ext.description || 'VS Code extension from Open VSX Registry',
          version: ext.version,
          publisher: ext.namespace,
          downloadCount: ext.downloadCount || 0,
          averageRating: ext.averageRating || 5,
          reviewCount: ext.reviewCount || 0,
          iconUrl: ext.files?.icon || null,
          repository: ext.repository || null,
          homepage: ext.homepage || null,
          categories: ext.categories || ['Utility'],
        })),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to search Open VSX marketplace' });
    }
  });

  // Repository-Aware Chat
  app.get('/api/v1/projects/:id/chat', (req, res) => {
    try {
      store.getProject(req.params.id);
      res.json({ messages: store.chatHistories.get(req.params.id) ?? [] });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Project not found' });
    }
  });

  app.post('/api/v1/projects/:id/chat', async (req, res) => {
    try {
      const question = String(req.body?.message ?? '').trim();
      if (!question) {
        return res.status(400).json({ error: 'Message is required.' });
      }
      const aiCtx = getSessionAiContext(req);
      const reply = await store.repoChat(req.params.id, question, aiCtx);
      res.json({ reply, messages: store.chatHistories.get(req.params.id) ?? [] });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Repository chat failed' });
    }
  });

  app.post('/api/v1/projects/:id/chat/stream', async (req, res) => {
    const question = String(req.body?.message ?? '').trim();
    if (!question) {
      return res.status(400).json({ error: 'Message is required.' });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const controller = new AbortController();
    res.on('close', () => controller.abort());

    try {
      const aiCtx = getSessionAiContext(req);
      const reply = await store.streamRepoChat(
        req.params.id,
        question,
        aiCtx,
        (token, provenance, modelUsed) => {
          res.write(
            `data: ${JSON.stringify({ type: 'chunk', token, provenance, modelUsed })}\n\n`
          );
        },
        controller.signal
      );
      res.write(
        `data: ${JSON.stringify({
          type: 'done',
          reply,
          messages: store.chatHistories.get(req.params.id) ?? [],
        })}\n\n`
      );
      res.end();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Streaming chat failed';
      res.write(`data: ${JSON.stringify({ type: 'error', error: message })}\n\n`);
      res.end();
    }
  });

  // Debugging Center
  app.get('/api/v1/projects/:id/debug', (req, res) => {
    try {
      store.getProject(req.params.id);
      res.json({ analyses: store.debugAnalyses.get(req.params.id) ?? [] });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Project not found' });
    }
  });

  app.post('/api/v1/projects/:id/debug', async (req, res) => {
    try {
      const errorLog = String(req.body?.errorLog ?? '').trim();
      if (!errorLog) {
        return res.status(400).json({ error: 'Error log or stack trace is required.' });
      }
      const aiCtx = getSessionAiContext(req);
      const analysis = await store.analyzeDebugError(req.params.id, errorLog, aiCtx);
      res.json({ analysis });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Debug analysis failed' });
    }
  });

  app.post('/api/v1/projects/:id/bug-audit', async (req, res) => {
    try {
      const aiCtx = getSessionAiContext(req);
      const report = await store.runProjectBugAudit(req.params.id, aiCtx);
      res.json({ report });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Bug audit failed';
      const status = msg.includes('not found') ? 404 : 500;
      res.status(status).json({ error: msg });
    }
  });

  // Engineering Tasks & Approvals
  app.get('/api/v1/agent/tasks', (req, res) => {
    const projectId = req.query.projectId ? String(req.query.projectId) : undefined;
    const priorityFilter = req.query.priority ? String(req.query.priority) : undefined;
    const all = Array.from(store.tasks.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    let filtered = projectId ? all.filter((t) => t.projectId === projectId) : all;
    if (priorityFilter === 'high' || priorityFilter === 'medium' || priorityFilter === 'low') {
      filtered = filtered.filter((t) => (t.priority ?? 'medium') === priorityFilter);
    }
    res.json({ tasks: filtered });
  });

  app.post('/api/v1/agent/tasks', async (req, res) => {
    try {
      const { projectId, title, description, executionMode, priority } = req.body ?? {};
      if (!projectId || !description) {
        return res.status(400).json({ error: 'projectId and description are required.' });
      }
      const validPriority: TaskPriority | undefined =
        priority === 'high' || priority === 'medium' || priority === 'low' ? priority : undefined;
      const aiCtx = getSessionAiContext(req);
      const task = await store.startAutonomousTask(
        {
          projectId,
          title: title || description.slice(0, 60),
          description,
          executionMode: executionMode === 'direct' ? 'direct' : 'approval',
          priority: validPriority,
        },
        aiCtx
      );
      res.status(201).json({ task, project: store.getProject(projectId) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Task failed' });
    }
  });

  app.patch('/api/v1/agent/tasks/:id/priority', (req, res) => {
    try {
      const priority = req.body?.priority;
      if (priority !== 'high' && priority !== 'medium' && priority !== 'low') {
        return res.status(400).json({ error: 'Priority must be high, medium, or low.' });
      }
      const task = store.updateTaskPriority(req.params.id, priority);
      res.json({ task });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Failed to update task priority' });
    }
  });

  app.post('/api/v1/approvals/:id/decision', async (req, res) => {
    try {
      const decision = req.body?.decision;
      if (decision !== 'approve' && decision !== 'reject') {
        res.status(400).json({ error: 'Choose approve or reject.' });
        return;
      }
      const task = await store.decideApproval(req.params.id, decision);
      const project = store.getProject(task.projectId);
      const securityFindings = store.getSecurityFindings(task.projectId);
      res.json({ task, project, securityFindings });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Approval decision failed' });
    }
  });

  app.post('/api/v1/agent/tasks/:id/rollback', (req, res) => {
    try {
      const task = store.rollbackTask(req.params.id);
      const project = store.getProject(task.projectId);
      const securityFindings = store.getSecurityFindings(task.projectId);
      res.json({ task, project, securityFindings });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Rollback failed' });
    }
  });

  app.post('/api/v1/agent/tasks/:id/cancel', (req, res) => {
    try {
      const task = store.cancelTask(req.params.id);
      res.json({ task });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Cancel failed' });
    }
  });

  // Policy Engine, Usage & Audit Logs
  app.get('/api/v1/policies', (_req, res) => {
    res.json({ policies: store.policies, presets: LLM_PROVIDER_PRESETS });
  });

  app.put('/api/v1/policies/:actionType', (req, res) => {
    const rule = store.policies.find((p) => p.actionType === req.params.actionType);
    if (!rule) return res.status(404).json({ error: 'Policy rule not found' });
    if (rule.actionType === 'access_secrets') {
      return res.status(403).json({ error: 'Secret access restriction cannot be disabled.' });
    }
    const level = req.body?.level;
    if (!['allowed', 'approval_required', 'explicit_approval', 'restricted'].includes(level)) {
      return res.status(400).json({ error: 'Invalid permission level' });
    }
    rule.level = level;
    store.logAudit({
      actor: 'developer',
      eventType: 'POLICY_CHECK',
      resourceType: 'policy',
      resourceId: rule.actionType,
      summary: `Updated permission policy "${rule.label}" -> ${level}.`,
    });
    store.emitSync('policy_updated');
    res.json({ policies: store.policies });
  });

  app.get('/api/v1/billing/usage', (_req, res) => {
    res.json({ usage: store.gateway.ledger, presets: LLM_PROVIDER_PRESETS });
  });

  app.put('/api/v1/billing/budget', (req, res) => {
    const monthlyBudgetUsd = Number(req.body?.monthlyBudgetUsd ?? 25);
    const monthlyTokenLimit = Number(req.body?.monthlyTokenLimit ?? 2_000_000);
    store.gateway.updateBudget(monthlyBudgetUsd, monthlyTokenLimit);
    store.emitSync('usage_updated');
    res.json({ usage: store.gateway.ledger });
  });

  app.get('/api/v1/audit', (_req, res) => {
    res.json({ auditLogs: store.auditLogs });
  });

  // Persistent Interactive VS Code-Style System Terminal Sessions
  app.get('/api/v1/terminal/profiles', requireSession, (_req, res) => {
    res.json({ profiles: getAvailableShellProfiles() });
  });

  app.get('/api/v1/terminal/sessions', requireSession, (_req, res) => {
    res.json({ sessions: terminalManager.listSessions() });
  });

  app.post('/api/v1/terminal/sessions', requireSession, terminalRateLimiter, (req, res) => {
    try {
      const shellPolicy = evaluatePolicy('arbitrary_shell', store.policies);
      if (shellPolicy.blocked) {
        store.gateway.recordUnauthorizedBlock();
        return res.status(403).json({ error: shellPolicy.reason });
      }

      const { profileId, projectId, cwd, title } = req.body ?? {};
      const projectRoots = store
        .listProjects()
        .map((p) => p.localPath)
        .filter((p): p is string => Boolean(p && fs.existsSync(p)));

      let workingDir = process.cwd();
      if (cwd && typeof cwd === 'string' && fs.existsSync(cwd)) {
        const resolved = path.resolve(cwd);
        if (!isAllowedTerminalDirectory(resolved, projectRoots)) {
          return res.status(403).json({ error: 'Requested working directory is outside workspace bounds.' });
        }
        workingDir = resolved;
      } else if (projectId && typeof projectId === 'string') {
        try {
          const proj = store.getProject(projectId);
          if (proj.localPath && fs.existsSync(proj.localPath)) {
            workingDir = path.resolve(proj.localPath);
          }
        } catch {
          // Fall back to process.cwd()
        }
      }

      const session = terminalManager.createSession({
        profileId: typeof profileId === 'string' ? (profileId as ShellProfileId) : undefined,
        cwd: workingDir,
        projectId: typeof projectId === 'string' ? projectId : undefined,
        title: typeof title === 'string' ? title : undefined,
      });

      store.logAudit({
        actor: 'developer',
        eventType: 'TERMINAL_EXEC',
        resourceType: 'terminal',
        resourceId: session.id,
        summary: `Opened live system shell "${session.shellLabel}" in ${path.basename(workingDir)}.`,
      });
      res.status(201).json({ session });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to start terminal session.' });
    }
  });

  app.post('/api/v1/terminal/sessions/:id/input', requireSession, keyboardLimiter, (req, res) => {
    try {
      const shellPolicy = evaluatePolicy('arbitrary_shell', store.policies);
      if (shellPolicy.blocked) {
        store.gateway.recordUnauthorizedBlock();
        return res.status(403).json({ error: shellPolicy.reason });
      }
      const input = typeof req.body?.input === 'string' ? req.body.input : '';
      const isCommandLine = Boolean(req.body?.isCommandLine);
      terminalManager.writeInput(req.params.id, input, isCommandLine);
      if (isCommandLine && input.trim()) {
        store.logAudit({
          actor: 'developer',
          eventType: 'TERMINAL_EXEC',
          resourceType: 'terminal',
          resourceId: req.params.id,
          summary: `Terminal input: "${input.trim().slice(0, 60)}"`,
        });
      }
      res.json({ ok: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to write terminal input.';
      const status = msg.startsWith('Blocked ') ? 403 : 400;
      res.status(status).json({ error: msg });
    }
  });

  app.post('/api/v1/terminal/sessions/:id/resize', requireSession, (req, res) => {
    try {
      terminalManager.resize(req.params.id, req.body?.cols, req.body?.rows);
      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Resize failed' });
    }
  });

  app.post('/api/v1/terminal/sessions/:id/interrupt', requireSession, (req, res) => {
    try {
      terminalManager.interruptSession(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Terminal session not found.' });
    }
  });

  app.delete('/api/v1/terminal/sessions/:id', requireSession, (req, res) => {
    terminalManager.killSession(req.params.id);
    res.json({ ok: true, sessions: terminalManager.listSessions() });
  });

  // Integrated Terminal Runner for Workspace & Project Execution
  app.post('/api/v1/terminal/exec', terminalRateLimiter, async (req, res) => {
    try {
      const shellPolicy = evaluatePolicy('arbitrary_shell', store.policies);
      if (shellPolicy.blocked) {
        store.gateway.recordUnauthorizedBlock();
        return res.status(403).json({ error: shellPolicy.reason });
      }

      const { command, cwd, projectId } = req.body ?? {};
      if (!command || typeof command !== 'string') {
        return res.status(400).json({ error: 'Command string is required.' });
      }

      const dangerReason = isDangerousTerminalCommand(command);
      if (dangerReason) {
        store.gateway.recordUnauthorizedBlock();
        store.logAudit({
          actor: 'policy-engine',
          eventType: 'POLICY_CHECK',
          resourceType: 'terminal',
          resourceId: command.slice(0, 40),
          summary: `Blocked unsafe terminal command: ${dangerReason}`,
        });
        return res.status(403).json({ error: dangerReason });
      }

      const projectRoots = store
        .listProjects()
        .map((p) => p.localPath)
        .filter((p): p is string => Boolean(p && fs.existsSync(p)));

      let workingDir = process.cwd();
      if (cwd && typeof cwd === 'string' && fs.existsSync(cwd)) {
        const resolvedCwd = path.resolve(cwd);
        if (!isAllowedTerminalDirectory(resolvedCwd, projectRoots)) {
          return res.status(403).json({ error: 'Requested working directory is outside allowed workspace bounds.' });
        }
        workingDir = resolvedCwd;
      } else if (projectId && typeof projectId === 'string') {
        try {
          const proj = store.getProject(projectId);
          if (proj.localPath && fs.existsSync(proj.localPath)) {
            workingDir = path.resolve(proj.localPath);
          }
        } catch {
          // Fall back to process.cwd()
        }
      }

      const startMs = Date.now();
      const trimmed = command.trim();

      // Built-in directory navigation: cd & pwd
      if (trimmed === 'cd' || trimmed === 'pwd') {
        return res.json({
          command,
          cwd: workingDir,
          stdout: workingDir + '\n',
          stderr: '',
          exitCode: 0,
          durationMs: Date.now() - startMs,
          timestamp: new Date().toISOString(),
        });
      }

      if (trimmed.startsWith('cd ') || trimmed.startsWith('cd\t')) {
        const target = trimmed.slice(3).trim().replace(/^['"]|['"]$/g, '');
        const targetResolved = path.resolve(workingDir, target);
        if (!isAllowedTerminalDirectory(targetResolved, projectRoots)) {
          return res.status(403).json({ error: 'Directory navigation outside allowed workspace bounds is blocked.' });
        }
        if (fs.existsSync(targetResolved) && fs.statSync(targetResolved).isDirectory()) {
          workingDir = targetResolved;
          return res.json({
            command,
            cwd: workingDir,
            stdout: `Current directory: ${workingDir}\n`,
            stderr: '',
            exitCode: 0,
            durationMs: Date.now() - startMs,
            timestamp: new Date().toISOString(),
          });
        } else {
          return res.json({
            command,
            cwd: workingDir,
            stdout: '',
            stderr: `cd: The system cannot find the path specified: "${target}"\n`,
            exitCode: 1,
            durationMs: Date.now() - startMs,
            timestamp: new Date().toISOString(),
          });
        }
      }

      const isWin = process.platform === 'win32';
      exec(
        command,
        {
          cwd: workingDir,
          env: sanitizeTerminalEnv(process.env),
          timeout: 45_000,
          maxBuffer: 1024 * 1024 * 8,
          ...(isWin ? {} : { shell: '/bin/sh' }),
        },
        (error, stdout, stderr) => {
        const durationMs = Date.now() - startMs;
        store.logAudit({
          actor: 'developer',
          eventType: 'TERMINAL_EXEC',
          resourceType: 'terminal',
          resourceId: command.slice(0, 40),
          summary: `Executed command "${command}" in ${path.basename(workingDir)} (exit code ${error ? (error.code ?? 1) : 0}).`,
        });
        res.json({
          command,
          cwd: workingDir,
          stdout: stdout || '',
          stderr: stderr || (error && error.message ? error.message : ''),
          exitCode: error ? (error.code ?? 1) : 0,
          durationMs,
          timestamp: new Date().toISOString(),
        });
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Terminal execution failed.' });
    }
  });

  // GitHub Integration: OAuth popup callback (returns minimal HTML postMessage snippet)
  const handleGitHubOAuthCallback = async (req: express.Request, res: express.Response) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const errorParam = typeof req.query.error === 'string' ? req.query.error : '';

    if (errorParam || !code || !state) {
      const msg = errorParam || 'Missing authorization code or state.';
      return res.status(400).send(`
        <html><body style="font-family:system-ui;padding:24px;background:#1c1c1e;color:#f5f5f7">
          <script>
            if (window.opener) {
              window.opener.postMessage({ type: 'GITHUB_OAUTH_ERROR', error: ${JSON.stringify(msg)} }, window.location.origin);
              window.close();
            }
          </script>
          <p>GitHub sign-in was cancelled. You may close this window.</p>
        </body></html>
      `);
    }

    try {
      const status = await githubService.completeOAuthCallback(code, state);
      return res.send(`
        <html><body style="font-family:system-ui;padding:24px;background:#1c1c1e;color:#f5f5f7">
          <script>
            if (window.opener) {
              window.opener.postMessage({ type: 'GITHUB_OAUTH_SUCCESS', username: ${JSON.stringify(status.username || '')} }, window.location.origin);
              window.close();
            } else {
              window.location.href = '/';
            }
          </script>
          <p>GitHub connected. This window should close automatically.</p>
        </body></html>
      `);
    } catch (err) {
      const errText = err instanceof Error ? err.message : 'GitHub OAuth failed';
      return res.status(400).send(`
        <html><body style="font-family:system-ui;padding:24px;background:#1c1c1e;color:#f5f5f7">
          <script>
            if (window.opener) {
              window.opener.postMessage({ type: 'GITHUB_OAUTH_ERROR', error: ${JSON.stringify(errText)} }, window.location.origin);
              window.close();
            }
          </script>
          <p>GitHub authentication error. You may close this window.</p>
        </body></html>
      `);
    }
  };

  app.get(['/auth/github/callback', '/auth/github/callback/'], handleGitHubOAuthCallback);

  // GitHub Account Status, OAuth URL & Personal Access Token Connection (session-scoped, never persisted in plaintext)
  app.get('/api/v1/github/status', (req, res) => {
    const token = extractBearerToken(req);
    if (!token || !store.getSessionByToken(token)) {
      return res.status(401).json({ error: 'Not authenticated' });
    }
    res.json({ status: githubService.getAccountStatus(token) });
  });

  app.get('/api/v1/github/oauth/url', (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token || !store.getSessionByToken(token)) {
        return res.status(401).json({ error: 'Not authenticated' });
      }
      const originFallback =
        typeof req.query.origin === 'string' && /^https?:\/\//.test(req.query.origin)
          ? req.query.origin
          : undefined;
      const url = githubService.createOAuthAuthorizeUrl(token, originFallback);
      res.json({ url });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'GitHub OAuth unavailable' });
    }
  });

  app.post('/api/v1/github/token', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token || !store.getSessionByToken(token)) {
        return res.status(401).json({ error: 'Not authenticated' });
      }
      const accessToken = String(req.body?.accessToken || '');
      const status = await githubService.connectWithToken(token, accessToken);
      res.json({ status });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to verify GitHub token' });
    }
  });

  app.delete('/api/v1/github/token', (req, res) => {
    const token = extractBearerToken(req);
    if (!token || !store.getSessionByToken(token)) {
      return res.status(401).json({ error: 'Not authenticated' });
    }
    githubService.clearSessionAuth(token);
    res.json({ status: githubService.getAccountStatus(token) });
  });

  app.post('/api/v1/github/import', async (req, res) => {
    try {
      const repoUrl = String(req.body?.repoUrl || '').trim();
      if (!repoUrl) {
        return res.status(400).json({ error: 'GitHub repository URL is required.' });
      }
      const parsed = parseGitHubRepoInput(repoUrl);
      const ghHeaders: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'DevMind-Studio',
      };
      const ghToken = process.env.GITHUB_TOKEN;
      if (ghToken) {
        ghHeaders.Authorization = `Bearer ${ghToken}`;
      }

      const repoRes = await fetch(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}`, { headers: ghHeaders });
      if (!repoRes.ok) {
        const errBody = await repoRes.json().catch(() => ({})) as { message?: string };
        return res.status(repoRes.status).json({ error: errBody.message || `GitHub API error (${repoRes.status})` });
      }
      const repoData = await repoRes.json() as {
        name: string;
        description: string | null;
        default_branch: string;
        pushed_at: string;
        stargazers_count: number;
        html_url: string;
      };

      const branch = repoData.default_branch || 'main';
      const [treeRes, commitsRes, contributorsRes] = await Promise.all([
        fetch(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}/git/trees/${branch}?recursive=1`, { headers: ghHeaders }),
        fetch(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}/commits?per_page=8`, { headers: ghHeaders }),
        fetch(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}/contributors?per_page=10`, { headers: ghHeaders }),
      ]);

      const treeJson = treeRes.ok ? (await treeRes.json() as { tree?: Array<{ path: string; type: string; size?: number }> }) : { tree: [] };
      const commitsJson = commitsRes.ok ? (await commitsRes.json() as Array<{ sha: string; commit: { message: string; author: { name: string; date: string } } }>) : [];
      const contributorsJson = contributorsRes.ok ? (await contributorsRes.json() as Array<{ login: string; avatar_url: string; contributions: number }>) : [];

      const textExts = /\.(ts|tsx|js|jsx|mjs|cjs|json|md|py|go|rs|java|css|scss|html|yml|yaml|toml|sql|sh|env\.example)$/i;
      const blobs = (treeJson.tree || [])
        .filter((item) => item.type === 'blob' && (item.size ?? 0) < 100_000 && textExts.test(item.path) && !item.path.includes('node_modules/'))
        .slice(0, 35);

      const files: Array<{ path: string; content: string }> = [];
      await Promise.all(
        blobs.map(async (blob) => {
          try {
            const rawRes = await fetch(`https://raw.githubusercontent.com/${parsed.owner}/${parsed.repo}/${branch}/${blob.path}`);
            if (rawRes.ok) {
              const content = await rawRes.text();
              files.push({ path: blob.path, content });
            }
          } catch {
            // Skip individual file fetch failures
          }
        })
      );

      res.json({
        name: repoData.name || parsed.repo,
        description: repoData.description || `Imported from ${parsed.owner}/${parsed.repo}`,
        localPath: `https://github.com/${parsed.owner}/${parsed.repo}`,
        files,
        githubMeta: {
          owner: parsed.owner,
          repo: parsed.repo,
          url: repoData.html_url,
          defaultBranch: branch,
          pushedAt: repoData.pushed_at,
          stars: repoData.stargazers_count,
          contributors: contributorsJson.map((c) => ({ login: c.login, avatarUrl: c.avatar_url, contributions: c.contributions })),
          recentCommits: commitsJson.map((c) => ({
            sha: c.sha.slice(0, 7),
            message: c.commit.message.split('\n')[0],
            author: c.commit.author?.name || 'Unknown',
            date: c.commit.author?.date || '',
          })),
        },
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to import GitHub repository' });
    }
  });

  // Project-Scoped GitHub Remote Link, Commits, Pull & Granular Staged Push
  app.post('/api/v1/projects/:id/github/link', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token || !store.getSessionByToken(token)) {
        return res.status(401).json({ error: 'Not authenticated' });
      }
      const repoInput = String(req.body?.repo || req.body?.remoteUrl || '');
      const branch = typeof req.body?.branch === 'string' ? req.body.branch : undefined;
      const ghToken = githubService.getSessionAccessToken(token);

      const { remote, commits } = await githubService.linkRepository(repoInput, branch, ghToken);
      const project = store.setProjectGitHubRemote(req.params.id, remote);
      res.json({ project, remote, commits });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to link GitHub repository' });
    }
  });

  app.delete('/api/v1/projects/:id/github/link', (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token || !store.getSessionByToken(token)) {
        return res.status(401).json({ error: 'Not authenticated' });
      }
      const project = store.setProjectGitHubRemote(req.params.id, undefined);
      res.json({ project });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to unlink GitHub repository' });
    }
  });

  app.get('/api/v1/projects/:id/github/commits', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token || !store.getSessionByToken(token)) {
        return res.status(401).json({ error: 'Not authenticated' });
      }
      const project = store.getProject(req.params.id);
      if (!project.githubRemote?.connected) {
        return res.json({ commits: [] });
      }
      const ghToken = githubService.getSessionAccessToken(token);
      const commits = await githubService.listCommits(
        project.githubRemote.owner,
        project.githubRemote.repo,
        project.githubRemote.branch,
        ghToken
      );
      res.json({ commits });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to fetch commits' });
    }
  });

  app.post('/api/v1/projects/:id/github/pull', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token || !store.getSessionByToken(token)) {
        return res.status(401).json({ error: 'Not authenticated' });
      }
      const project = store.getProject(req.params.id);
      if (!project.githubRemote?.connected) {
        return res.status(400).json({ error: 'Link a GitHub repository before pulling.' });
      }
      const ghToken = githubService.getSessionAccessToken(token);
      const pulled = await githubService.pullFromRemote(project.githubRemote, ghToken);
      const updatedProject = store.applyGitHubPull(
        project.id,
        pulled.files,
        pulled.commitSha,
        pulled.commitMessage
      );
      const commits = await githubService
        .listCommits(
          project.githubRemote.owner,
          project.githubRemote.repo,
          project.githubRemote.branch,
          ghToken
        )
        .catch(() => []);
      res.json({ project: updatedProject, result: pulled.result, commits });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'GitHub pull failed' });
    }
  });

  app.post('/api/v1/projects/:id/github/push', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token || !store.getSessionByToken(token)) {
        return res.status(401).json({ error: 'Not authenticated' });
      }
      const project = store.getProject(req.params.id);
      const ghToken = githubService.getSessionAccessToken(token);
      if (!ghToken) {
        return res.status(401).json({
          error: 'Connect your GitHub account or Personal Access Token before pushing commits.',
        });
      }

      const stagedPaths = Array.isArray(req.body?.stagedPaths)
        ? req.body.stagedPaths.map((p: unknown) => String(p))
        : [];
      const commitMessage = String(req.body?.commitMessage || '');

      const result = await githubService.pushStagedFiles(project, {
        stagedPaths,
        commitMessage,
        accessToken: ghToken,
      });

      const updatedProject = store.markGitHubFilesPushed(
        project.id,
        result.pushedFiles || stagedPaths,
        result.commitSha || '',
        commitMessage
      );

      const commits = project.githubRemote
        ? await githubService
            .listCommits(
              project.githubRemote.owner,
              project.githubRemote.repo,
              project.githubRemote.branch,
              ghToken
            )
            .catch(() => [])
        : [];

      res.json({ project: updatedProject, result, commits });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'GitHub push failed' });
    }
  });

  // Explicit 404 JSON guard so /api/* never falls through to Vite HTML
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vitePkg = 'vite';
    const viteMod = (await import(/* @vite-ignore */ vitePkg)) as typeof import('vite');
    const vite = await viteMod.createServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = options?.distDir
      ? path.resolve(options.distDir)
      : process.env.DEVMIND_DIST_DIR
      ? path.resolve(process.env.DEVMIND_DIST_DIR)
      : path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  return new Promise((resolve, reject) => {
    const server = app.listen(PORT, HOST, () => {
      const address = server.address();
      const boundPort = typeof address === 'object' && address ? address.port : PORT;
      console.log(`DevMind Studio listening on http://${HOST}:${boundPort}`);
      resolve({ server, port: boundPort });
    });
    server.on('close', () => {
      terminalManager.disposeAll();
      store.flushToDisk();
      for (const sseRes of activeSseResponses) {
        try {
          sseRes.end();
        } catch {
          // ignore already-closed stream
        }
      }
      activeSseResponses.clear();
    });
    server.on('error', reject);
  });
}

if (process.env.DEVMIND_EMBEDDED !== '1') {
  startServer().catch((err) => {
    console.error('DevMind Studio server failed to start:', err);
    process.exit(1);
  });
}
