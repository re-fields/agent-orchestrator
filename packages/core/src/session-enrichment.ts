/**
 * Session Enrichment — runtime state probing and plugin resolution.
 *
 * Extracted from session-manager.ts. Functions accept a context object
 * with { config, registry } or explicit parameters.
 */

import { statSync } from "node:fs";
import { join } from "node:path";
import {
  SessionNotFoundError,
  type Session,
  type SessionId,
  type OrchestratorConfig,
  type ProjectConfig,
  type Runtime,
  type Agent,
  type Workspace,
  type Tracker,
  type SCM,
  type PluginRegistry,
} from "./types.js";
import { readMetadataRaw, updateMetadata } from "./metadata.js";
import { resolveAgentSelection, resolveSessionRole } from "./agent-selection.js";
import { repairSingleSessionMetadataOnRead } from "./session-metadata-repair.js";
import {
  ensureOpenCodeSessionMapping,
  type OpenCodeSessionListEntry,
} from "./opencode-session-ops.js";

export interface SessionEnrichmentContext {
  config: OrchestratorConfig;
  registry: PluginRegistry;
}

export interface LocatedSession {
  raw: Record<string, string>;
  sessionsDir: string;
  project: ProjectConfig;
  projectId: string;
}

export const TERMINAL_SESSION_STATUSES = new Set([
  "killed",
  "done",
  "merged",
  "terminated",
  "cleanup",
]);

/** Resolve which plugins to use for a project. */
export function resolvePlugins(
  registry: PluginRegistry,
  config: OrchestratorConfig,
  project: ProjectConfig,
  agentName?: string,
) {
  const runtime = registry.get<Runtime>("runtime", project.runtime ?? config.defaults.runtime);
  const agent = registry.get<Agent>("agent", agentName ?? project.agent ?? config.defaults.agent);
  const workspace = registry.get<Workspace>(
    "workspace",
    project.workspace ?? config.defaults.workspace,
  );
  const tracker = project.tracker
    ? registry.get<Tracker>("tracker", project.tracker.plugin)
    : null;
  const scm = project.scm ? registry.get<SCM>("scm", project.scm.plugin) : null;

  return { runtime, agent, workspace, tracker, scm };
}

export function resolveSelectionForSession(
  config: OrchestratorConfig,
  project: ProjectConfig,
  sessionId: string,
  metadata: Record<string, string>,
) {
  return resolveAgentSelection({
    role: resolveSessionRole(sessionId, metadata),
    project,
    defaults: config.defaults,
    persistedAgent: metadata["agent"],
  });
}

export function findSessionRecord(
  config: OrchestratorConfig,
  getProjectSessionsDir: (project: ProjectConfig) => string,
  sessionId: SessionId,
): LocatedSession | null {
  for (const [projectId, project] of Object.entries(config.projects)) {
    const sessionsDir = getProjectSessionsDir(project);
    const raw = readMetadataRaw(sessionsDir, sessionId);
    if (!raw) continue;

    let modifiedAt: Date | undefined;
    try {
      modifiedAt = statSync(join(sessionsDir, sessionId)).mtime;
    } catch {
      modifiedAt = undefined;
    }

    const repaired = repairSingleSessionMetadataOnRead(sessionsDir, {
      sessionName: sessionId,
      raw,
      modifiedAt,
    });

    return { raw: repaired.raw, sessionsDir, project, projectId };
  }

  return null;
}

export function requireSessionRecord(
  config: OrchestratorConfig,
  getProjectSessionsDir: (project: ProjectConfig) => string,
  sessionId: SessionId,
): LocatedSession {
  const located = findSessionRecord(config, getProjectSessionsDir, sessionId);
  if (!located) {
    throw new SessionNotFoundError(sessionId);
  }
  return located;
}

/**
 * Ensure session has a runtime handle (fabricate one if missing) and enrich
 * with live runtime state + activity detection. Used by both list() and get().
 */
export async function ensureHandleAndEnrich(
  session: Session,
  sessionName: string,
  sessionsDir: string,
  project: ProjectConfig,
  effectiveAgentName: string,
  plugins: ReturnType<typeof resolvePlugins>,
  config: OrchestratorConfig,
  sessionListPromise?: Promise<OpenCodeSessionListEntry[]>,
): Promise<void> {
  await ensureOpenCodeSessionMapping(
    session,
    sessionName,
    sessionsDir,
    effectiveAgentName,
    updateMetadata,
    sessionListPromise,
  );

  const tmuxNameFromMetadata = session.metadata["tmuxName"]?.trim();
  const hasTmuxNameFromMetadata =
    typeof tmuxNameFromMetadata === "string" && tmuxNameFromMetadata.length > 0;
  const handleFromMetadata = session.runtimeHandle !== null || hasTmuxNameFromMetadata;
  if (!handleFromMetadata) {
    session.runtimeHandle = {
      id: sessionName,
      runtimeName: project.runtime ?? config.defaults.runtime,
      data: {},
    };
  } else if (!session.runtimeHandle && hasTmuxNameFromMetadata) {
    session.runtimeHandle = {
      id: tmuxNameFromMetadata,
      runtimeName: project.runtime ?? config.defaults.runtime,
      data: {},
    };
  }
  await enrichSessionWithRuntimeState(session, plugins, handleFromMetadata, config);
}

/**
 * Enrich session with live runtime state (alive/exited) and activity detection.
 * Mutates the session object in place.
 */
export async function enrichSessionWithRuntimeState(
  session: Session,
  plugins: ReturnType<typeof resolvePlugins>,
  handleFromMetadata: boolean,
  config: OrchestratorConfig,
): Promise<void> {
  // Skip all subprocess/IO work for sessions already known to be terminal.
  if (TERMINAL_SESSION_STATUSES.has(session.status)) {
    session.activity = "exited";
    return;
  }

  // Check runtime liveness — but only if the handle came from metadata.
  if (handleFromMetadata && session.runtimeHandle && plugins.runtime) {
    try {
      const alive = await plugins.runtime.isAlive(session.runtimeHandle);
      if (!alive) {
        session.status = "killed";
        session.activity = "exited";
        return;
      }
    } catch {
      // Can't check liveness — continue to activity detection
    }
  }

  // Detect activity independently of runtime handle.
  if (plugins.agent) {
    try {
      const detected = await plugins.agent.getActivityState(session, config.readyThresholdMs);
      if (detected !== null) {
        session.activity = detected.state;
        if (detected.timestamp && detected.timestamp > session.lastActivityAt) {
          session.lastActivityAt = detected.timestamp;
        }
      }
    } catch {
      // Can't detect activity — keep existing value
    }

    // Enrich with live agent session info (summary, cost).
    try {
      const info = await plugins.agent.getSessionInfo(session);
      if (info) {
        session.agentInfo = info;
      }
    } catch {
      // Can't get session info — keep existing values
    }
  }
}
