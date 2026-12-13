// SPDX-License-Identifier: MIT
// Copyright (c) 2026 DevMind Systems
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { isDangerousTerminalCommand, sanitizeTerminalEnv } from './securityEngine.ts';

export type ShellProfileId = 'powershell' | 'pwsh' | 'cmd' | 'git-bash' | 'bash' | 'zsh' | 'sh';

export interface ShellProfileInfo {
  id: ShellProfileId;
  label: string;
  executable: string;
  isDefault: boolean;
}

export interface PublicTerminalSession {
  id: string;
  title: string;
  profileId: ShellProfileId;
  shellLabel: string;
  cwd: string;
  projectId?: string;
  pid: number | null;
  status: 'running' | 'exited';
  exitCode: number | null;
  createdAt: string;
}

interface InternalTerminalSession {
  id: string;
  title: string;
  profileId: ShellProfileId;
  shellLabel: string;
  cwd: string;
  projectId?: string;
  process: ChildProcessWithoutNullStreams;
  status: 'running' | 'exited';
  exitCode: number | null;
  scrollback: string;
  events: EventEmitter;
  createdAt: string;
}

const MAX_SCROLLBACK_CHARS = 65_536;

function findExecutableOnPath(exeName: string): string | null {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, exeName);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function getWindowsSystemExecutable(exeName: string, fallbackCommand = exeName): string {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || process.env.windir;
  const systemExecutable = systemRoot
    ? path.join(systemRoot, 'System32', exeName)
    : null;
  return systemExecutable && fs.existsSync(systemExecutable) ? systemExecutable : fallbackCommand;
}

export function getAvailableShellProfiles(): ShellProfileInfo[] {
  if (process.platform === 'win32') {
    const profiles: ShellProfileInfo[] = [];
    const pwshPath = findExecutableOnPath('pwsh.exe');
    if (pwshPath) {
      profiles.push({
        id: 'pwsh',
        label: 'PowerShell 7',
        executable: pwshPath,
        isDefault: true,
      });
    }
    profiles.push({
      id: 'powershell',
      label: 'Windows PowerShell',
      executable: getWindowsSystemExecutable(
        path.join('WindowsPowerShell', 'v1.0', 'powershell.exe'),
        'powershell.exe'
      ),
      isDefault: !pwshPath,
    });
    profiles.push({
      id: 'cmd',
      label: 'Command Prompt (cmd)',
      executable: getWindowsSystemExecutable('cmd.exe'),
      isDefault: false,
    });
    const gitBashCandidates = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    ];
    const gitBash = gitBashCandidates.find((p) => fs.existsSync(p));
    if (gitBash) {
      profiles.push({
        id: 'git-bash',
        label: 'Git Bash',
        executable: gitBash,
        isDefault: false,
      });
    }
    return profiles;
  }

  const unixProfiles: ShellProfileInfo[] = [];
  if (fs.existsSync('/bin/zsh') || fs.existsSync('/usr/bin/zsh')) {
    unixProfiles.push({
      id: 'zsh',
      label: 'zsh',
      executable: fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/usr/bin/zsh',
      isDefault: true,
    });
  }
  if (fs.existsSync('/bin/bash') || fs.existsSync('/usr/bin/bash')) {
    unixProfiles.push({
      id: 'bash',
      label: 'bash',
      executable: fs.existsSync('/bin/bash') ? '/bin/bash' : '/usr/bin/bash',
      isDefault: unixProfiles.length === 0,
    });
  }
  unixProfiles.push({
    id: 'sh',
    label: 'sh',
    executable: '/bin/sh',
    isDefault: unixProfiles.length === 0,
  });
  return unixProfiles;
}

function buildShellSpawnSpec(profile: ShellProfileInfo): { exe: string; args: string[] } {
  if (profile.id === 'powershell' || profile.id === 'pwsh') {
    // Persistent interactive PowerShell REPL loop with unbuffered UTF-8 streaming and real location prompt
    const psScript = [
      '$ErrorActionPreference = "Continue";',
      '$__esc = [char]27;',
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
      '[Console]::InputEncoding = [System.Text.Encoding]::UTF8;',
      'function PromptStr { return "$__esc[32mPS " + (Get-Location).Path + "$__esc[0m> "; }',
      '[Console]::Write((PromptStr));',
      'while (($__dmLine = [Console]::In.ReadLine()) -ne $null) {',
      '  $__t = $__dmLine.Trim();',
      '  if ($__t -eq "exit") { break }',
      '  if ($__t -eq "cls" -or $__t -eq "clear") { [Console]::Write("$__esc[2J$__esc[3J$__esc[H"); [Console]::Write((PromptStr)); continue }',
      '  if ($__t.Length -gt 0) {',
      '    try {',
      '      Invoke-Expression $__dmLine 2>&1 | Out-String -Stream | ForEach-Object { [Console]::WriteLine($_) }',
      '    } catch {',
      '      [Console]::WriteLine("$__esc[31m" + $_.Exception.Message + "$__esc[0m")',
      '    }',
      '  }',
      '  [Console]::Write((PromptStr));',
      '}',
    ].join(' ');
    return {
      exe: profile.executable,
      args: ['-NoLogo', '-NoProfile', '-Command', psScript],
    };
  }

  if (profile.id === 'cmd') {
    return {
      exe: profile.executable,
      args: ['/Q', '/K', 'prompt $E[32m$P$E[0m$G '],
    };
  }

  if (profile.id === 'git-bash') {
    return {
      exe: profile.executable,
      args: ['--login', '-i'],
    };
  }

  return {
    exe: profile.executable,
    args: ['-i'],
  };
}

export class TerminalManager {
  private sessions = new Map<string, InternalTerminalSession>();
  private counter = 0;

  private toPublic(rec: InternalTerminalSession): PublicTerminalSession {
    return {
      id: rec.id,
      title: rec.title,
      profileId: rec.profileId,
      shellLabel: rec.shellLabel,
      cwd: rec.cwd,
      projectId: rec.projectId,
      pid: rec.process.pid ?? null,
      status: rec.status,
      exitCode: rec.exitCode,
      createdAt: rec.createdAt,
    };
  }

  private appendScrollback(rec: InternalTerminalSession, text: string): void {
    // Normalize bare LF to CRLF so xterm.js renders newlines cleanly at column 0
    const normalized = text.replace(/\r?\n/g, '\r\n');
    rec.scrollback = (rec.scrollback + normalized).slice(-MAX_SCROLLBACK_CHARS);
    rec.events.emit('data', { type: 'output', chunk: normalized });
  }

  public listSessions(): PublicTerminalSession[] {
    return Array.from(this.sessions.values()).map((s) => this.toPublic(s));
  }

  public getSession(id: string): InternalTerminalSession {
    const rec = this.sessions.get(id);
    if (!rec) {
      throw new Error(`Terminal session not found: ${id}`);
    }
    return rec;
  }

  public createSession(opts: {
    profileId?: ShellProfileId;
    cwd: string;
    projectId?: string;
    title?: string;
  }): PublicTerminalSession {
    const available = getAvailableShellProfiles();
    const chosen =
      available.find((p) => p.id === opts.profileId) ??
      available.find((p) => p.isDefault) ??
      available[0];

    const spec = buildShellSpawnSpec(chosen);
    const child = spawn(spec.exe, spec.args, {
      cwd: opts.cwd,
      env: sanitizeTerminalEnv(process.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.counter += 1;
    const id = `term_${crypto.randomBytes(4).toString('hex')}`;
    const title = opts.title?.trim() || `${chosen.label} (${this.counter})`;

    const rec: InternalTerminalSession = {
      id,
      title,
      profileId: chosen.id,
      shellLabel: chosen.label,
      cwd: opts.cwd,
      projectId: opts.projectId,
      process: child,
      status: 'running',
      exitCode: null,
      scrollback: '',
      events: new EventEmitter(),
      createdAt: new Date().toISOString(),
    };
    rec.events.setMaxListeners(25);

    child.stdout.on('data', (buf: Buffer) => {
      this.appendScrollback(rec, buf.toString('utf8'));
    });

    child.stderr.on('data', (buf: Buffer) => {
      this.appendScrollback(rec, `\x1b[31m${buf.toString('utf8')}\x1b[0m`);
    });

    child.on('exit', (code) => {
      rec.status = 'exited';
      rec.exitCode = code ?? 0;
      const exitMsg = `\r\n\x1b[90m[Process exited with code ${rec.exitCode}]\x1b[0m\r\n`;
      rec.scrollback = (rec.scrollback + exitMsg).slice(-MAX_SCROLLBACK_CHARS);
      rec.events.emit('data', { type: 'exit', chunk: exitMsg, exitCode: rec.exitCode });
    });

    child.on('error', (err) => {
      rec.status = 'exited';
      rec.exitCode = 1;
      const errMsg = `\r\n\x1b[31mFailed to spawn ${chosen.label}: ${err.message}\x1b[0m\r\n`;
      rec.scrollback = (rec.scrollback + errMsg).slice(-MAX_SCROLLBACK_CHARS);
      rec.events.emit('data', { type: 'exit', chunk: errMsg, exitCode: 1 });
    });

    this.sessions.set(id, rec);
    return this.toPublic(rec);
  }

  public writeInput(id: string, input: string, isCommandLine = false): void {
    const rec = this.getSession(id);
    if (rec.status !== 'running' || !rec.process.stdin.writable) {
      throw new Error('Terminal session has exited. Open a new terminal tab to continue.');
    }
    if (isCommandLine) {
      const cleaned = input.replace(/[\r\n]+$/, '');
      if (cleaned.trim()) {
        const dangerReason = isDangerousTerminalCommand(cleaned);
        if (dangerReason) {
          throw new Error(dangerReason);
        }
      }
      rec.process.stdin.write(`${cleaned}${process.platform === 'win32' ? '\r\n' : '\n'}`);
      return;
    }
    rec.process.stdin.write(input);
  }

  public interruptSession(id: string): void {
    const rec = this.getSession(id);
    if (rec.status !== 'running') return;
    if (rec.process.stdin.writable) {
      rec.process.stdin.write('\x03');
    }
    if (process.platform !== 'win32') {
      try {
        rec.process.kill('SIGINT');
      } catch {
        // ignore if already exited
      }
    }
  }

  public killSession(id: string): boolean {
    const rec = this.sessions.get(id);
    if (!rec) return false;
    try {
      rec.process.kill();
    } catch {
      // ignore if already terminated
    }
    rec.status = 'exited';
    rec.events.removeAllListeners();
    this.sessions.delete(id);
    return true;
  }

  public disposeAll(): void {
    for (const id of Array.from(this.sessions.keys())) {
      this.killSession(id);
    }
  }
}
