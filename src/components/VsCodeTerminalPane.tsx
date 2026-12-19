// SPDX-License-Identifier: MIT
// Copyright (c) 2026 DevMind Systems
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import {
  ChevronDown,
  Eraser,
  Loader2,
  Plus,
  SquareTerminal,
  StopCircle,
  Trash2,
} from 'lucide-react';
import { devmindApi } from '../services/api';

interface ShellProfile {
  id: string;
  label: string;
  executable: string;
  isDefault: boolean;
}

interface TerminalSessionInfo {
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
}

interface VsCodeTerminalPaneProps {
  activeProjectId?: string;
  projectName?: string;
  visible: boolean;
  onStatusChange?: (busy: boolean) => void;
}

export const VsCodeTerminalPane: React.FC<VsCodeTerminalPaneProps> = ({
  activeProjectId,
  visible,
  onStatusChange,
}) => {
  const [profiles, setProfiles] = useState<ShellProfile[]>([]);
  const [sessions, setSessions] = useState<TerminalSessionInfo[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const [spawning, setSpawning] = useState(false);
  const [termError, setTermError] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const esRef = useRef<EventSource | null>(null);

  const activeIdRef = useRef<string | null>(null);
  activeIdRef.current = activeId;

  const activeSession = sessions.find((s) => s.id === activeId) ?? null;

  const sendCommandLine = useCallback(async (sessionId: string, cmdLine: string) => {
    setTermError(null);
    try {
      onStatusChange?.(true);
      await devmindApi.writeTerminalInput(sessionId, cmdLine, true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Terminal input failed.';
      setTermError(msg);
      termRef.current?.write(`\r\n\x1b[31m[Blocked / Error] ${msg}\x1b[0m\r\n`);
    } finally {
      onStatusChange?.(false);
    }
  }, [onStatusChange]);

  const handleCreateTerminal = useCallback(
    async (profileId?: string) => {
      setProfileMenuOpen(false);
      setSpawning(true);
      setTermError(null);
      try {
        const res = await devmindApi.createTerminalSession({
          profileId,
          projectId: activeProjectId,
        });
        setSessions((prev) => [...prev, res.session]);
        setActiveId(res.session.id);
      } catch (err) {
        setTermError(err instanceof Error ? err.message : 'Unable to start system terminal.');
      } finally {
        setSpawning(false);
      }
    },
    [activeProjectId]
  );

  const handleKillTerminal = async (sessionId: string) => {
    try {
      await devmindApi.killTerminalSession(sessionId);
    } catch {
      // ignore if already exited
    }
    setSessions((prev) => {
      const remaining = prev.filter((s) => s.id !== sessionId);
      if (activeId === sessionId) {
        setActiveId(remaining[remaining.length - 1]?.id ?? null);
      }
      return remaining;
    });
  };

  const handleInterrupt = async () => {
    if (!activeId) return;
    try {
      await devmindApi.interruptTerminalSession(activeId);
    } catch {
      // ignore
    }
  };

  // Bootstrap shell profiles & initial persistent system shell when first shown
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;

    const init = async () => {
      try {
        const [profRes, sessRes] = await Promise.all([
          devmindApi.listTerminalProfiles(),
          devmindApi.listTerminalSessions(),
        ]);
        if (cancelled) return;
        setProfiles(profRes.profiles);
        const relevant = sessRes.sessions.filter(s => s.projectId === activeProjectId && s.status === "running");
        if (relevant.length > 0) {
          setSessions(relevant);
          setActiveId((curr) => curr ?? relevant[0].id);
        } else {
          const created = await devmindApi.createTerminalSession({ projectId: activeProjectId });
          if (cancelled) return;
          setSessions([created.session]);
          setActiveId(created.session.id);
        }
      } catch (err) {
        if (!cancelled) {
          setTermError(err instanceof Error ? err.message : 'Unable to initialize system terminal.');
        }
      }
    };

    if (sessions.length === 0) {
      void init();
    }
    return () => {
      cancelled = true;
    };
  }, [visible, activeProjectId, sessions.length]);

  // Mount xterm.js canvas once when container is ready
  useEffect(() => {
    if (!containerRef.current || termRef.current) return;

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'bar',
      fontSize: 12,
      lineHeight: 1.35,
      fontFamily: '"JetBrains Mono", "Cascadia Code", Consolas, ui-monospace, monospace',
      scrollback: 3000,
      theme: {
        background: '#141519',
        foreground: '#e5e7eb',
        cursor: '#60a5fa',
        selectionBackground: 'rgba(96, 165, 250, 0.28)',
        black: '#1f2937',
        red: '#f87171',
        green: '#4ade80',
        yellow: '#fbbf24',
        blue: '#60a5fa',
        magenta: '#c084fc',
        cyan: '#22d3ee',
        white: '#f3f4f6',
      },
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(containerRef.current);
    fitAddon.fit();

    termRef.current = term;
    fitRef.current = fitAddon;

    // Keep input ordered across asynchronous HTTP requests. The PTY handles echo and line editing.
    let queue = Promise.resolve();
    term.attachCustomKeyEventHandler(event => {
      // Let Chromium dispatch one native paste instead of sending Ctrl+V to the PTY.
      if (event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'v') return false;
      if (event.ctrlKey && event.key.toLowerCase() === 'c' && term.hasSelection()) {
        if (event.type === 'keydown') void navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
        return false;
      }
      return true;
    });
    const dataDispose = term.onData(data => {
      const id = activeIdRef.current;
      if (!id) return;
      queue = queue.then(async () => {
        await devmindApi.writeTerminalInput(id, data, false);
      }).catch(error => setTermError(error instanceof Error ? error.message : 'Terminal input failed.'));
    });
    const resize = term.onResize(({ cols, rows }) => {
      const id = activeIdRef.current;
      if (id) void devmindApi.resizeTerminal(id, cols, rows).catch(() => {});
    });

    const resizeObs = new ResizeObserver(() => {
      try {
        fitAddon.fit();
      } catch {
        // ignore layout transitions
      }
    });
    resizeObs.observe(containerRef.current);

    return () => {
      resizeObs.disconnect();
      resize.dispose();
      dataDispose.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, []);

  // Refit and focus xterm whenever visibility changes
  useEffect(() => {
    if (!visible) return;
    window.setTimeout(() => {
      try {
        fitRef.current?.fit();
        termRef.current?.focus();
      } catch {
        // ignore
      }
    }, 40);
  }, [visible, activeId]);

  // Connect EventSource stream whenever activeId changes
  useEffect(() => {
    esRef.current?.close();
    esRef.current = null;
    if (!activeId || !termRef.current) return;

    termRef.current.reset();
    void devmindApi.resizeTerminal(activeId, termRef.current.cols, termRef.current.rows).catch(() => {});


    const es = new EventSource(devmindApi.getTerminalStreamUrl(activeId));
    esRef.current = es;

    es.onopen = () => {
      setTermError(null);
    };

    es.onerror = () => {
      setTermError('Terminal output stream disconnected. Retrying connection...');
    };

    es.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data) as {
          type: string;
          chunk?: string;
          exitCode?: number;
        };
        if (msg.type === 'replay') termRef.current?.reset();
        if (msg.chunk) {
          termRef.current?.write(msg.chunk);
        }
        if (msg.type === 'exit') {
          setSessions((prev) =>
            prev.map((s) =>
              s.id === activeId ? { ...s, status: 'exited', exitCode: msg.exitCode ?? 0 } : s
            )
          );
        }
      } catch {
        // ignore malformed chunk
      }
    };

    return () => {
      es.close();
      esRef.current = null;
    };
  }, [activeId]);

  return (
    <div className="h-full flex bg-[#141519] text-xs select-text overflow-hidden">
      {/* Main Left Area: Toolbar + Real xterm.js System Shell Canvas */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        {/* VS Code Terminal Action Strip */}
        <div className="h-8 px-2.5 border-b border-white/10 bg-[#1b1d23] flex items-center justify-between gap-2 shrink-0 min-w-0">
          <div className="flex items-center gap-1.5 overflow-x-auto min-w-0 flex-1">
            <span className="text-[10px] font-mono uppercase tracking-wider text-zinc-400 shrink-0">
              Shell:
            </span>
            {[
              { label: 'pwd', cmd: activeSession?.profileId === 'cmd' ? 'cd' : 'pwd' },
              { label: 'node -v', cmd: 'node -v' },
              { label: 'git status', cmd: 'git status' },
              { label: 'ls / dir', cmd: activeSession?.profileId === 'cmd' ? 'dir' : 'ls' },
            ].map((preset) => (
              <button
                key={preset.label}
                type="button"
                disabled={!activeId || activeSession?.status !== 'running'}
                onClick={() => {
                  if (!activeId) return;

                  void sendCommandLine(activeId, preset.cmd);
                  termRef.current?.focus();
                }}
                className="h-5 px-2 rounded bg-white/5 hover:bg-white/10 border border-white/10 text-[10px] font-mono text-zinc-300 hover:text-white disabled:opacity-40 shrink-0 transition-colors"
              >
                {preset.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {spawning && <Loader2 className="w-3 h-3 animate-spin text-blue-400" />}
            {termError && (
              <span className="text-[10px] text-red-400 max-w-[220px] truncate" title={termError}>
                {termError}
              </span>
            )}
            <button
              type="button"
              disabled={!activeId || activeSession?.status !== 'running'}
              onClick={() => void handleInterrupt()}
              title="Send Interrupt (Ctrl+C)"
              className="h-5 px-1.5 rounded hover:bg-white/10 text-zinc-400 hover:text-amber-300 disabled:opacity-35 inline-flex items-center gap-1 text-[10px] font-mono"
            >
              <StopCircle className="w-3 h-3" />
              Ctrl+C
            </button>
            <button
              type="button"
              onClick={() => termRef.current?.clear()}
              title="Clear Terminal (Ctrl+L)"
              className="h-5 px-1.5 rounded hover:bg-white/10 text-zinc-400 hover:text-white inline-flex items-center"
            >
              <Eraser className="w-3 h-3" />
            </button>
          </div>
        </div>

        {/* xterm.js Canvas */}
        <div
          ref={containerRef}
          onClick={() => termRef.current?.focus()}
          className="flex-1 min-h-0 px-2 py-1.5 overflow-hidden cursor-text"
        />
      </div>

      {/* Right VS Code-Style Terminal Sessions Switcher & Shell Profile Picker */}
      <div className="w-[172px] shrink-0 border-l border-white/10 bg-[#181a20] flex flex-col select-none">
        <div className="h-8 px-2 border-b border-white/10 flex items-center justify-between gap-1 relative shrink-0">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
            Terminals ({sessions.length})
          </span>
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              disabled={spawning}
              onClick={() => void handleCreateTerminal()}
              title="New Terminal"
              className="w-6 h-6 rounded hover:bg-white/10 flex items-center justify-center text-zinc-300 hover:text-white disabled:opacity-40"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setProfileMenuOpen((v) => !v)}
              title="Launch Profile (PowerShell, cmd, Bash...)"
              aria-label="Select shell profile"
              className="w-5 h-6 rounded hover:bg-white/10 flex items-center justify-center text-zinc-400 hover:text-white"
            >
              <ChevronDown className="w-3 h-3" />
            </button>
          </div>

          {profileMenuOpen && (
            <div className="absolute right-1 top-8 z-30 w-44 rounded-md border border-white/15 bg-[#20232b] shadow-xl py-1">
              <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                Select Shell Profile
              </div>
              {profiles.map((prof) => (
                <button
                  key={prof.id}
                  type="button"
                  onClick={() => void handleCreateTerminal(prof.id)}
                  className="w-full px-2.5 py-1.5 text-left text-[11px] text-zinc-200 hover:bg-blue-600/30 hover:text-white flex items-center justify-between"
                >
                  <span className="truncate">{prof.label}</span>
                  {prof.isDefault && (
                    <span className="text-[9px] font-mono text-blue-400">default</span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex-1 overflow-y-auto p-1 space-y-0.5">
          {sessions.map((sess) => {
            const isSelected = sess.id === activeId;
            return (
              <div
                key={sess.id}
                onClick={() => {
                  setActiveId(sess.id);
                  setProfileMenuOpen(false);
                }}
                className={`group px-2 py-1.5 rounded flex items-center justify-between gap-1.5 cursor-pointer text-[11px] transition-colors ${
                  isSelected
                    ? 'bg-white/12 text-white font-medium'
                    : 'text-zinc-400 hover:bg-white/5 hover:text-zinc-200'
                }`}
              >
                <div className="flex items-center gap-1.5 min-w-0">
                  <SquareTerminal
                    className={`w-3.5 h-3.5 shrink-0 ${
                      sess.status === 'running' ? 'text-emerald-400' : 'text-zinc-500'
                    }`}
                  />
                  <span className="truncate font-mono text-[10.5px]">{sess.title}</span>
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleKillTerminal(sess.id);
                  }}
                  title="Kill Terminal"
                  className="opacity-60 group-hover:opacity-100 p-0.5 rounded hover:text-red-400 shrink-0"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
