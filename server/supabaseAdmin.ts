// SPDX-License-Identifier: MIT
// Copyright (c) 2026 DevMind Systems
/**
 * server/supabaseAdmin.ts
 * Server-side Supabase admin client for DevMind AI backend.
 * Uses the service-role key — NEVER expose this in client-side code.
 *
 * Key responsibilities:
 *  - Verify Supabase JWT tokens from the Electron EXE (no domain restrictions)
 *  - Sync user profiles, projects, and audit logs to Supabase Postgres
 *  - Register device sessions so users stay signed in across EXE restarts
 */

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Request, Response, NextFunction } from 'express';
import { validateOutboundServiceUrl } from './securityEngine.ts';

// ── Env vars & runtime configuration ──────────────────────────────────────────
let runtimeSupabaseUrl = (process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL ?? '').trim();
let runtimeServiceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY ?? '').trim();
let runtimeAnonKey = (
  process.env.SUPABASE_ANON_KEY ??
  process.env.VITE_SUPABASE_ANON_KEY ??
  ''
).trim();

// Admin client — full DB access when service role key is set, or auth verification with anon key
let _adminClient: SupabaseClient | null = null;

export function configureSupabaseRuntime(opts: {
  url: string;
  anonKey: string;
  serviceRoleKey?: string;
}): void {
  const cleanUrl = opts.url.trim().replace(/\/+$/, '');
  const cleanAnon = opts.anonKey.trim();
  const parsed = validateOutboundServiceUrl(cleanUrl, {
    allowLoopback: false,
    requireHttps: true,
    label: 'Supabase URL',
  });
  const host = parsed.hostname.toLowerCase();
  if (!host.endsWith('.supabase.co') && !host.endsWith('.supabase.in')) {
    throw new Error('Supabase URL must point to a valid *.supabase.co or *.supabase.in domain.');
  }
  if (!cleanAnon || cleanAnon.length < 20) {
    throw new Error('Valid Supabase anon key is required.');
  }
  runtimeSupabaseUrl = cleanUrl;
  runtimeAnonKey = cleanAnon;
  if (opts.serviceRoleKey?.trim()) {
    runtimeServiceKey = opts.serviceRoleKey.trim();
  }
  _adminClient = null;
}

function getAdminClient(): SupabaseClient {
  if (!_adminClient) {
    if (!runtimeSupabaseUrl) {
      throw new Error('[DevMind] SUPABASE_URL is missing. Configure it in .env or Settings.');
    }
    const key = runtimeServiceKey || runtimeAnonKey;
    if (!key) {
      throw new Error(
        '[DevMind] Neither SUPABASE_SERVICE_ROLE_KEY nor SUPABASE_ANON_KEY is set.'
      );
    }
    _adminClient = createClient(runtimeSupabaseUrl, key, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false,
      },
    });
  }
  return _adminClient;
}

export function isSupabaseConfigured(): boolean {
  return Boolean(runtimeSupabaseUrl && (runtimeServiceKey || runtimeAnonKey));
}

// ── Token verification ────────────────────────────────────────────────────────

export interface VerifiedSupabaseUser {
  id: string;
  email: string | null;
  displayName: string | null;
  avatarUrl: string | null;
}

/**
 * Verify a Supabase access token (JWT).
 * Works across web and Electron desktop sessions with zero domain restrictions.
 */
export async function verifySupabaseToken(
  accessToken: string
): Promise<VerifiedSupabaseUser | null> {
  try {
    const admin = getAdminClient();
    const { data, error } = await admin.auth.getUser(accessToken);
    if (error || !data.user) return null;
    const u = data.user;
    return {
      id: u.id,
      email: u.email ?? null,
      displayName:
        (u.user_metadata?.full_name as string | undefined) ??
        (u.user_metadata?.name as string | undefined) ??
        null,
      avatarUrl: (u.user_metadata?.avatar_url as string | undefined) ?? null,
    };
  } catch {
    return null;
  }
}

// ── Express middleware ────────────────────────────────────────────────────────

declare module 'express-serve-static-core' {
  interface Request {
    supabaseUser?: VerifiedSupabaseUser;
  }
}

/**
 * Optional Express middleware: enriches req.supabaseUser if a valid
 * Supabase Bearer token is present. Does NOT block the request on failure —
 * the existing DevMind session system remains the primary auth gate.
 */
export async function supabaseAuthMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  if (!isSupabaseConfigured()) {
    next();
    return;
  }
  const header = req.headers['x-supabase-auth'] ?? req.headers.authorization;
  if (typeof header !== 'string') {
    next();
    return;
  }
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : header.trim();
  if (!token) {
    next();
    return;
  }
  try {
    const user = await verifySupabaseToken(token);
    if (user) req.supabaseUser = user;
  } catch {
    // Non-fatal — fall through to DevMind session auth
  }
  next();
}

// ── DB sync helpers ───────────────────────────────────────────────────────────

/**
 * Upsert a user profile row (called after sign-in or profile update).
 */
export async function upsertUserProfile(opts: {
  userId: string;
  displayName: string;
  email: string | null;
  avatarUrl?: string | null;
}): Promise<void> {
  if (!isSupabaseConfigured()) return;
  const admin = getAdminClient();
  await admin.from('user_profiles').upsert(
    {
      id: opts.userId,
      display_name: opts.displayName || 'Developer',
      email: opts.email,
      avatar_url: opts.avatarUrl ?? null,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'id' }
  );
}

/**
 * Register or refresh a device session for Electron EXE.
 * This avoids Firebase's authorized-domain requirement on Windows.
 */
export async function upsertDeviceSession(opts: {
  userId: string;
  deviceName?: string;
  platform?: string;
}): Promise<string | null> {
  if (!isSupabaseConfigured()) return null;
  const admin = getAdminClient();
  const { data } = await admin
    .from('device_sessions')
    .upsert(
      {
        user_id: opts.userId,
        device_name: opts.deviceName ?? 'Desktop',
        platform: opts.platform ?? process.platform,
        last_active_at: new Date().toISOString(),
      },
      { onConflict: 'user_id,device_name' }
    )
    .select('id')
    .single();
  return data?.id ?? null;
}

/**
 * Write an audit log entry to Supabase (non-blocking, best-effort).
 */
export async function logAuditToSupabase(opts: {
  userId: string | null;
  eventType: string;
  resourceType?: string;
  resourceId?: string;
  summary: string;
}): Promise<void> {
  if (!isSupabaseConfigured()) return;
  try {
    const admin = getAdminClient();
    await admin.from('audit_logs').insert({
      user_id: opts.userId,
      event_type: opts.eventType,
      resource_type: opts.resourceType ?? null,
      resource_id: opts.resourceId ?? null,
      summary: opts.summary,
    });
  } catch {
    // Non-fatal
  }
}
