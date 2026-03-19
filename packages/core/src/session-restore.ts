/**
 * Session Restore — restore killed/terminated sessions.
 *
 * Extracted from session-manager.ts. Uses deps callbacks to avoid
 * circular imports back to session-manager.
 */

import { existsSync } from "node:fs";
import {
  isRestorable,
  NON_RESTORABLE_STATUSES,
  SessionNotFoundError,
  SessionNotRestorableError,
  WorkspaceMissingError,
  type Session,
  type SessionId,
  type OrchestratorConfig,
  type ProjectConfig,
  type PluginRegistry,
  type AgentPermissionMode,
} from "./types.js";
import {
  readArchivedMetadataRaw,
  writeMetadata,
  updateMetadata,
} from "./metadata.js";
import { asValidOpenCodeSessionId } from "./opencode-session-id.js";
import {
  discoverOpenCodeSessionIdByTitle,
  OPENCODE_INTERACTIVE_DISCOVERY_TIMEOUT_MS,
} from "./opencode-session-ops.js";
import { metadataToSession } from "./session-config-helpers.js";
import type { LocatedSession } from "./session-enrichment.js";

export interface RestoreDeps {
  config: OrchestratorConfig;
  registry: PluginRegistry;
  findSessionRecord: (sessionId: SessionId) => LocatedSession | null;
  getProjectSessionsDir: (project: ProjectConfig) => string;
  resolvePlugins: (project: ProjectConfig, agentName?: string) => {
    runtime: import("./types.js").Runtime | null;
    agent: import("./types.js").Agent | null;
    workspace: import("./types.js").Workspace | null;
    tracker: import("./types.js").Tracker | null;
    scm: import("./types.js").SCM | null;
  };
  resolveSelectionForSession: (
    project: ProjectConfig,
    sessionId: string,
    raw: Record<string, string>,
  ) => {
    agentName: string;
    agentConfig: Record<string, unknown>;
    role: string;
    model?: string;
    permissions?: AgentPermissionMode;
    subagent?: string;
  };
  enrichSessionWithRuntimeState: (
    session: Session,
    plugins: ReturnType<RestoreDeps["resolvePlugins"]>,
    handleFromMetadata: boolean,
  ) => Promise<void>;
}

export function createRestore(deps: RestoreDeps) {
  const { config } = deps;

  return async function restore(sessionId: SessionId): Promise<Session> {
    // 1. Find session metadata across all projects (active first, then archive)
    let raw: Record<string, string> | null = null;
    let sessionsDir: string | null = null;
    let project: ProjectConfig | undefined;
    let projectId: string | undefined;
    let fromArchive = false;

    const activeRecord = deps.findSessionRecord(sessionId);
    if (activeRecord) {
      raw = activeRecord.raw;
      sessionsDir = activeRecord.sessionsDir;
      project = activeRecord.project;
      projectId = activeRecord.projectId;
    }

    // Fall back to archived metadata (killed/cleaned sessions)
    if (!raw) {
      for (const [key, proj] of Object.entries(config.projects)) {
        const dir = deps.getProjectSessionsDir(proj);
        const archived = readArchivedMetadataRaw(dir, sessionId);
        if (archived) {
          raw = archived;
          sessionsDir = dir;
          project = proj;
          projectId = key;
          fromArchive = true;
          break;
        }
      }
    }

    if (!raw || !sessionsDir || !project || !projectId) {
      throw new SessionNotFoundError(sessionId);
    }

    const selection = deps.resolveSelectionForSession(project, sessionId, raw);
    const selectedAgent = selection.agentName;
    if (selectedAgent === "opencode" && !asValidOpenCodeSessionId(raw["opencodeSessionId"])) {
      const discovered = await discoverOpenCodeSessionIdByTitle(
        sessionId,
        OPENCODE_INTERACTIVE_DISCOVERY_TIMEOUT_MS,
      );
      if (!discovered) {
        throw new SessionNotRestorableError(sessionId, "OpenCode session mapping is missing");
      }
      raw = { ...raw, opencodeSessionId: discovered };
      if (!fromArchive) {
        updateMetadata(sessionsDir, sessionId, { opencodeSessionId: discovered });
      }
    }

    // 2. Reconstruct Session from metadata and enrich with live runtime state.
    const session = metadataToSession(sessionId, raw, projectId);
    const plugins = deps.resolvePlugins(project, selection.agentName);
    await deps.enrichSessionWithRuntimeState(session, plugins, true);

    // 3. Validate restorability
    if (!isRestorable(session)) {
      if (NON_RESTORABLE_STATUSES.has(session.status)) {
        throw new SessionNotRestorableError(sessionId, `status is "${session.status}"`);
      }
      throw new SessionNotRestorableError(sessionId, "session is not in a terminal state");
    }

    if (fromArchive) {
      writeMetadata(sessionsDir, sessionId, {
        worktree: raw["worktree"] ?? "",
        branch: raw["branch"] ?? "",
        status: raw["status"] ?? "killed",
        role: raw["role"],
        tmuxName: raw["tmuxName"],
        issue: raw["issue"],
        pr: raw["pr"],
        prAutoDetect:
          raw["prAutoDetect"] === "off" ? "off" : raw["prAutoDetect"] === "on" ? "on" : undefined,
        summary: raw["summary"],
        project: raw["project"],
        agent: raw["agent"],
        createdAt: raw["createdAt"],
        runtimeHandle: raw["runtimeHandle"],
        opencodeSessionId: raw["opencodeSessionId"],
      });
    }

    // 4. Validate required plugins
    if (!plugins.runtime) {
      throw new Error(`Runtime plugin '${project.runtime ?? config.defaults.runtime}' not found`);
    }
    if (!plugins.agent) {
      throw new Error(`Agent plugin '${selection.agentName}' not found`);
    }

    // 5. Check workspace
    const workspacePath = raw["worktree"] || project.path;
    const workspaceExists = plugins.workspace?.exists
      ? await plugins.workspace.exists(workspacePath)
      : existsSync(workspacePath);

    if (!workspaceExists) {
      if (!plugins.workspace?.restore) {
        throw new WorkspaceMissingError(workspacePath, "workspace plugin does not support restore");
      }
      if (!session.branch) {
        throw new WorkspaceMissingError(workspacePath, "branch metadata is missing");
      }
      try {
        const wsInfo = await plugins.workspace.restore(
          {
            projectId,
            project,
            sessionId,
            branch: session.branch,
          },
          workspacePath,
        );

        if (plugins.workspace.postCreate) {
          await plugins.workspace.postCreate(wsInfo, project);
        }
      } catch (err) {
        throw new WorkspaceMissingError(
          workspacePath,
          `restore failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // 6. Destroy old runtime if still alive
    if (session.runtimeHandle) {
      try {
        await plugins.runtime.destroy(session.runtimeHandle);
      } catch {
        // Best effort — may already be gone
      }
    }

    // 7. Get launch command — try restore command first, fall back to fresh launch
    let launchCommand: string;
    const agentLaunchConfig = {
      sessionId,
      projectConfig: {
        ...project,
        agentConfig: {
          ...selection.agentConfig,
          ...(selection.role === "orchestrator" ? { permissions: "permissionless" as const } : {}),
          ...(session.metadata?.opencodeSessionId
            ? { opencodeSessionId: session.metadata.opencodeSessionId }
            : {}),
        },
      },
      issueId: session.issueId ?? undefined,
      permissions: selection.role === "orchestrator" ? "permissionless" : selection.permissions,
      model: selection.model,
      subagent: selection.subagent,
    };

    if (plugins.agent.getRestoreCommand) {
      const restoreCmd = await plugins.agent.getRestoreCommand(session, project);
      launchCommand = restoreCmd ?? plugins.agent.getLaunchCommand(agentLaunchConfig);
    } else {
      launchCommand = plugins.agent.getLaunchCommand(agentLaunchConfig);
    }

    const environment = plugins.agent.getEnvironment(agentLaunchConfig);

    // 8. Create runtime (reuse tmuxName from metadata)
    const tmuxName = raw["tmuxName"];
    const handle = await plugins.runtime.create({
      sessionId: tmuxName ?? sessionId,
      workspacePath,
      launchCommand,
      environment: {
        ...environment,
        AO_SESSION: sessionId,
        AO_DATA_DIR: sessionsDir,
        AO_SESSION_NAME: sessionId,
        ...(tmuxName && { AO_TMUX_NAME: tmuxName }),
      },
    });

    // 9. Update metadata
    const now = new Date().toISOString();
    updateMetadata(sessionsDir, sessionId, {
      status: "spawning",
      runtimeHandle: JSON.stringify(handle),
      restoredAt: now,
    });

    // 10. Run postLaunchSetup (non-fatal)
    const restoredSession: Session = {
      ...session,
      status: "spawning",
      activity: "active",
      workspacePath,
      runtimeHandle: handle,
      restoredAt: new Date(now),
    };

    if (plugins.agent.postLaunchSetup) {
      try {
        const metadataBeforePostLaunch = { ...(restoredSession.metadata ?? {}) };
        await plugins.agent.postLaunchSetup(restoredSession);

        const metadataAfterPostLaunch = restoredSession.metadata ?? {};
        const metadataUpdates = Object.fromEntries(
          Object.entries(metadataAfterPostLaunch).filter(
            ([key, value]) => metadataBeforePostLaunch[key] !== value,
          ),
        );

        if (Object.keys(metadataUpdates).length > 0) {
          updateMetadata(sessionsDir, sessionId, metadataUpdates);
        }
      } catch {
        // Non-fatal — session is already running
      }
    }

    return restoredSession;
  };
}
