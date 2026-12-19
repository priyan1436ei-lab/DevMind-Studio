// SPDX-License-Identifier: MIT
// Copyright (c) 2026 DevMind Systems
import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Blocks,
  ChevronDown,
  ChevronUp,
  Info,
  Loader2,
  Maximize2,
  Minimize2,
  ScrollText,
  ShieldAlert,
  Terminal as TerminalIcon,
} from 'lucide-react';
import type {
  AuditLogEntry,
  ExtensionDiagnostic,
  ExtensionRuntimeLog,
  SecurityFinding,
} from '../types/devmind';
import { VsCodeTerminalPane } from './VsCodeTerminalPane';

export type WorkbenchTab = 'problems' | 'extensions' | 'audit' | 'terminal';

interface BottomWorkbenchPanelProps {
  diagnostics: ExtensionDiagnostic[];
  securityFindings: SecurityFinding[];
  runtimeLogs: ExtensionRuntimeLog[];
  auditLogs: AuditLogEntry[];
  activeTab: WorkbenchTab;
  onTabChange: (tab: WorkbenchTab) => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
  onOpenFileLine: (filePath: string, line: number) => void;
  activeProjectId?: string;
  projectName?: string;
}

export const BottomWorkbenchPanel: React.FC<BottomWorkbenchPanelProps> = ({
  diagnostics,
  securityFindings,
  runtimeLogs,
  auditLogs,
  activeTab,
  onTabChange,
  collapsed,
  onToggleCollapse,
  onOpenFileLine,
  activeProjectId,
  projectName = 'workspace',
}) => {
  const [severityFilter, setSeverityFilter] = useState<'all' | 'error' | 'warning' | 'info'>('all');
  const [terminalBusy, setTerminalBusy] = useState(false);
  const [panelMaximized, setPanelMaximized] = useState(false);

  const openSecurity = useMemo(
    () => securityFindings.filter((f) => f.status === 'open'),
    [securityFindings]
  );

  const combinedProblems = useMemo(() => {
    const items: Array<{
      id: string;
      severity: 'error' | 'warning' | 'info';
      source: string;
      code: string;
      message: string;
      filePath: string;
      line: number;
    }> = [
      ...openSecurity.map((f) => ({
        id: `sec:${f.id}`,
        severity: (f.severity === 'critical' || f.severity === 'high' ? 'error' : 'warning') as
          | 'error'
          | 'warning',
        source: `Security (${f.cwe})`,
        code: f.ruleId,
        message: f.title,
        filePath: f.filePath,
        line: f.line,
      })),
      ...diagnostics.map((d) => ({
        id: `ext:${d.id}`,
        severity: d.severity,
        source: d.source,
        code: d.code,
        message: d.message,
        filePath: d.filePath,
        line: d.line,
      })),
    ];

    if (severityFilter === 'all') return items;
    return items.filter((item) => item.severity === severityFilter);
  }, [openSecurity, diagnostics, severityFilter]);

  const errorCount = useMemo(
    () =>
      openSecurity.filter((f) => f.severity === 'critical' || f.severity === 'high').length +
      diagnostics.filter((d) => d.severity === 'error').length,
    [openSecurity, diagnostics]
  );

  const warningCount = useMemo(
    () =>
      openSecurity.filter((f) => f.severity !== 'critical' && f.severity !== 'high').length +
      diagnostics.filter((d) => d.severity === 'warning').length,
    [openSecurity, diagnostics]
  );

  const totalProblems = openSecurity.length + diagnostics.length;

  return (
    <div className="border-t border-[var(--border-hairline)] bg-[var(--surface-elevated)] flex flex-col shrink-0">
      {/* Apple Xcode-style Segmented Console Header */}
      <div className="min-h-10 py-1 px-2.5 flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] apple-vibrancy select-none">
        <div className="apple-segmented min-w-0 overflow-x-auto max-w-full shrink">
          <button
            type="button"
            data-active={activeTab === 'problems' && !collapsed}
            onClick={() => {
              onTabChange('problems');
              if (collapsed) onToggleCollapse();
            }}
            className="apple-segmented-item h-6 px-2 text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] inline-flex items-center gap-1 whitespace-nowrap shrink-0"
          >
            <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
            <span>Problems</span>
            <span className="font-mono tabular-nums text-[10px] text-[var(--ink-muted)]">
              {totalProblems}
            </span>
          </button>

          <button
            type="button"
            data-active={activeTab === 'extensions' && !collapsed}
            onClick={() => {
              onTabChange('extensions');
              if (collapsed) onToggleCollapse();
            }}
            className="apple-segmented-item h-6 px-2 text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] inline-flex items-center gap-1 whitespace-nowrap shrink-0"
          >
            <Blocks className="w-3.5 h-3.5 shrink-0" />
            <span>Extensions</span>
            <span className="font-mono tabular-nums text-[10px] text-[var(--ink-muted)]">
              {runtimeLogs.length}
            </span>
          </button>

          <button
            type="button"
            data-active={activeTab === 'terminal' && !collapsed}
            onClick={() => {
              onTabChange('terminal');
              if (collapsed) onToggleCollapse();
            }}
            className="apple-segmented-item h-6 px-2 text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] inline-flex items-center gap-1 whitespace-nowrap shrink-0"
          >
            <TerminalIcon className="w-3.5 h-3.5 text-[var(--status-success)] shrink-0" />
            <span>Terminal</span>
            {terminalBusy && <Loader2 className="w-3 h-3 animate-spin text-[var(--accent-primary)]" />}
          </button>

          <button
            type="button"
            data-active={activeTab === 'audit' && !collapsed}
            onClick={() => {
              onTabChange('audit');
              if (collapsed) onToggleCollapse();
            }}
            className="apple-segmented-item h-6 px-2 text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] inline-flex items-center gap-1 whitespace-nowrap shrink-0"
          >
            <ScrollText className="w-3.5 h-3.5 shrink-0" />
            <span>Audit Log</span>
            <span className="font-mono tabular-nums text-[10px] text-[var(--ink-muted)]">
              {auditLogs.length}
            </span>
          </button>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {!collapsed && activeTab === 'problems' && (
            <div className="flex items-center gap-1.5 text-[11px] shrink-0">
              <span className="hidden xl:inline font-mono tabular-nums text-[var(--status-danger)] whitespace-nowrap">
                {errorCount} errors
              </span>
              <span className="hidden xl:inline text-[var(--ink-muted)]">·</span>
              <span className="hidden xl:inline font-mono tabular-nums text-[var(--status-warning)] whitespace-nowrap">
                {warningCount} warnings
              </span>
              <select
                value={severityFilter}
                onChange={(e) => setSeverityFilter(e.target.value as 'all' | 'error' | 'warning' | 'info')}
                aria-label="Filter problems by severity"
                className="h-6 px-1.5 text-[11px] rounded-md bg-[var(--surface-canvas)] border border-[var(--border-hairline)] text-[var(--ink-primary)] focus:outline-none shrink-0"
              >
                <option value="all">All ({totalProblems})</option>
                <option value="error">Errors ({errorCount})</option>
                <option value="warning">Warnings ({warningCount})</option>
                <option value="info">Info</option>
              </select>
            </div>
          )}

          <button
            type="button"
            onClick={() => {
              if (collapsed) onToggleCollapse();
              setPanelMaximized((v) => !v);
            }}
            title={panelMaximized ? 'Restore panel size' : 'Maximize panel size'}
            className="w-7 h-7 flex items-center justify-center rounded-lg text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] transition-colors shrink-0"
          >
            {panelMaximized ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>

          <button
            type="button"
            onClick={onToggleCollapse}
            title={collapsed ? 'Expand console' : 'Collapse console'}
            className="w-7 h-7 flex items-center justify-center rounded-lg text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] transition-colors shrink-0"
          >
            {collapsed ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {/* Body */}
      {!collapsed && (
        <div className={`${panelMaximized ? 'h-[340px]' : 'h-[210px]'} overflow-y-auto overflow-x-hidden bg-[var(--surface-canvas)] transition-all`}>
          {activeTab === 'problems' && (
            combinedProblems.length === 0 ? (
              <div className="h-full flex items-center justify-center text-xs text-[var(--ink-muted)]">
                No problems detected in the active workspace.
              </div>
            ) : (
              <div className="divide-y divide-[var(--border-hairline)]">
                {combinedProblems.map((problem) => (
                  <button
                    key={problem.id}
                    type="button"
                    onClick={() => onOpenFileLine(problem.filePath, problem.line)}
                    className="w-full px-3.5 py-2 text-left hover:bg-[var(--surface-hover)] flex flex-col gap-0.5 text-xs transition-colors overflow-hidden"
                  >
                    <div className="flex items-center justify-between gap-3 w-full min-w-0">
                      <div className="flex items-center gap-2 flex-1 min-w-0 overflow-hidden">
                        {problem.severity === 'error' ? (
                          <AlertCircle className="w-3.5 h-3.5 text-[var(--status-danger)] shrink-0" />
                        ) : problem.severity === 'warning' ? (
                          <AlertTriangle className="w-3.5 h-3.5 text-[var(--status-warning)] shrink-0" />
                        ) : (
                          <Info className="w-3.5 h-3.5 text-[var(--status-info)] shrink-0" />
                        )}
                        <span className="text-[var(--ink-primary)] font-medium truncate">
                          {problem.message}
                        </span>
                      </div>
                      <span className="text-[11px] font-mono tabular-nums text-[var(--ink-secondary)] shrink-0 max-w-[45%] truncate text-right">
                        {problem.filePath}:{problem.line}
                      </span>
                    </div>
                    <div className="pl-5.5 text-[10.5px] font-mono text-[var(--ink-muted)] truncate w-full text-left">
                      {problem.source} · {problem.code}
                    </div>
                  </button>
                ))}
              </div>
            )
          )}

          {activeTab === 'extensions' && (
            runtimeLogs.length === 0 ? (
              <div className="h-full flex items-center justify-center text-xs text-[var(--ink-muted)]">
                No Extension Host runtime activity logged yet.
              </div>
            ) : (
              <div className="divide-y divide-[var(--border-hairline)] font-mono text-xs">
                {runtimeLogs.map((log) => (
                  <div key={log.id} className="px-4 py-1.5 flex items-center gap-3">
                    <span className="text-[11px] text-[var(--ink-muted)] tabular-nums shrink-0">
                      {new Date(log.timestamp).toLocaleTimeString()}
                    </span>
                    <span
                      className={`text-[10px] uppercase w-10 shrink-0 ${
                        log.level === 'error'
                          ? 'text-[var(--status-danger)]'
                          : log.level === 'warn'
                          ? 'text-[var(--status-warning)]'
                          : 'text-[var(--accent-primary)]'
                      }`}
                    >
                      {log.level}
                    </span>
                    <span className="text-[11px] text-[var(--ink-secondary)] shrink-0">
                      {log.extensionId}
                    </span>
                    <span className="text-[11px] text-[var(--ink-muted)] shrink-0">[{log.event}]</span>
                    <span className="text-[var(--ink-primary)] truncate">{log.message}</span>
                  </div>
                ))}
              </div>
            )
          )}

          {activeTab === 'audit' && (
            auditLogs.length === 0 ? (
              <div className="h-full flex items-center justify-center text-xs text-[var(--ink-muted)]">
                No audit entries recorded yet.
              </div>
            ) : (
              <div className="divide-y divide-[var(--border-hairline)] font-mono text-xs">
                {auditLogs.slice(0, 80).map((entry) => (
                  <div key={entry.id} className="px-4 py-1.5 flex items-center justify-between gap-4">
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="text-[11px] text-[var(--ink-muted)] tabular-nums shrink-0">
                        {new Date(entry.timestamp).toLocaleTimeString()}
                      </span>
                      <span className="text-[11px] text-[var(--accent-primary)] shrink-0">
                        {entry.eventType}
                      </span>
                      <span className="text-[var(--ink-primary)] truncate font-sans">
                        {entry.summary}
                      </span>
                    </div>
                    <span className="text-[11px] text-[var(--ink-muted)] shrink-0">
                      {entry.actor}
                    </span>
                  </div>
                ))}
              </div>
            )
          )}
          {activeTab === 'terminal' && (
            <VsCodeTerminalPane key={activeProjectId}
              activeProjectId={activeProjectId}
              projectName={projectName}
              visible={activeTab === 'terminal' && !collapsed}
              onStatusChange={setTerminalBusy}
            />
          )}
        </div>
      )}
    </div>
  );
};
