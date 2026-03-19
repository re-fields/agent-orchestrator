/**
 * Session Manager — CRUD for agent sessions.
 *
 * Orchestrates Runtime, Agent, and Workspace plugins to:
 * - Spawn new sessions (create workspace → create runtime → launch agent)
 * - List sessions (from metadata + live runtime checks)
 * - Kill sessions (agent → runtime → workspace cleanup)
 * - Cleanup completed sessions (PR merged / issue closed)
 * - Send messages to running sessions
 *
 * Reference: scripts/claude-ao-session, scripts/send-to-session
 */

import { statSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  isIssueNotFoundError,
  isRestorable,
  NON_RESTORABLE_STATUSES,
  SessionNotFoundError,
  SessionNotRestorableError,
  WorkspaceMissingError,
  type OpenCodeSessionManager,
  type Session,
  type SessionId,
  type SessionSpawnConfig,
  type OrchestratorSpawnConfig,
  type CleanupResult,
  type ClaimPROptions,
  type ClaimPRResult,
  type OrchestratorConfig,
  type ProjectConfig,
  type Runtime,
  type Agent,
  type Workspace,
  type Tracker,
  type SCM,
  type PluginRegistry,
  type RuntimeHandle,
  type Issue,
  isOrchestratorSession,
  PR_STATE,
} from "./types.js";
import {
  readMetadataRaw,
  readArchivedMetadataRaw,
  writeMetadata,
  updateMetadata,
  deleteMetadata,
  listMetadata,
  reserveSessionId,
} from "./metadata.js";
import { buildPrompt } from "./prompt-builder.js";
import {
  getProjectBaseDir,
  generateTmuxName,
  generateConfigHash,
  validateAndStoreOrigin,
} from "./paths.js";
import { asValidOpenCodeSessionId } from "./opencode-session-id.js";
import { normalizeOrchestratorSessionStrategy } from "./orchestrator-session-strategy.js";
import { safeJsonParse } from "./utils/validation.js";
import { resolveAgentSelection, resolveSessionRole } from "./agent-selection.js";
import {
  getProjectSessionsDir as _getProjectSessionsDir,
  getProjectPause as _getProjectPause,
  shouldDestroyWorkspacePath as _shouldDestroyWorkspacePath,
  metadataToSession,
} from "./session-config-helpers.js";
import {
  deleteOpenCodeSession,
  fetchOpenCodeSessionList,
  discoverOpenCodeSessionIdsByTitle,
  discoverOpenCodeSessionIdByTitle,
  findOpenCodeSessionIds,
  resolveOpenCodeSessionReuse,
  ensureOpenCodeSessionMapping,
  sortSessionIdsForReuse,
  markArchivedOpenCodeCleanup,
  listArchivedSessionIds,
  OPENCODE_DISCOVERY_TIMEOUT_MS,
  OPENCODE_INTERACTIVE_DISCOVERY_TIMEOUT_MS,
  type OpenCodeSessionListEntry,
} from "./opencode-session-ops.js";
import {
  loadActiveSessionRecords,
  repairSessionMetadataOnRead,
  repairSingleSessionMetadataOnRead,
  isOrchestratorSessionRecord,
  isCleanupProtectedSession,
  PR_TRACKING_STATUSES,
  type ActiveSessionRecord,
} from "./session-metadata-repair.js";
import {
  resolvePlugins as _resolvePlugins,
  resolveSelectionForSession as _resolveSelectionForSession,
  findSessionRecord as _findSessionRecord,
  requireSessionRecord as _requireSessionRecord,
  ensureHandleAndEnrich as _ensureHandleAndEnrich,
  enrichSessionWithRuntimeState as _enrichSessionWithRuntimeState,
  TERMINAL_SESSION_STATUSES,
  type LocatedSession,
} from "./session-enrichment.js";
import { createSend } from "./session-communication.js";
import { createRestore } from "./session-restore.js";
import { createCleanup } from "./session-cleanup.js";

const execFileAsync = promisify(execFile);

/** Escape regex metacharacters in a string. */
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Get the next session number for a project. */
function getNextSessionNumber(existingSessions: string[], prefix: string): number {
  let max = 0;
  const pattern = new RegExp(`^${escapeRegex(prefix)}-(\\d+)$`);
  for (const name of existingSessions) {
    const match = name.match(pattern);
    if (match) {
      const num = parseInt(match[1], 10);
      if (num > max) max = num;
    }
  }
  return max + 1;
}

function getSessionNumber(sessionId: string, prefix: string): number | undefined {
  const match = sessionId.match(new RegExp(`^${escapeRegex(prefix)}-(\\d+)$`));
  if (!match) return undefined;

  const parsed = Number.parseInt(match[1], 10);
  return Number.isNaN(parsed) ? undefined : parsed;
}


export interface SessionManagerDeps {
  config: OrchestratorConfig;
  registry: PluginRegistry;
}

/** Create a SessionManager instance. */
export function createSessionManager(deps: SessionManagerDeps): OpenCodeSessionManager {
  const { config, registry } = deps;

  // Thin wrappers binding config.configPath to imported helpers
  function getProjectSessionsDir(project: ProjectConfig): string {
    return _getProjectSessionsDir(config.configPath, project);
  }

  function getProjectPause(project: ProjectConfig) {
    return _getProjectPause(config.configPath, project);
  }

  function shouldDestroyWorkspacePath(
    project: ProjectConfig | undefined,
    projectId: string | undefined,
    workspacePath: string,
  ): boolean {
    return _shouldDestroyWorkspacePath(config.configPath, project, projectId, workspacePath);
  }


  async function listRemoteSessionNumbers(project: ProjectConfig): Promise<number[]> {
    try {
      const { stdout } = await execFileAsync(
        "git",
        ["ls-remote", "--heads", "origin", `session/${project.sessionPrefix}-*`],
        {
          cwd: project.path,
          timeout: 5_000,
        },
      );

      return stdout
        .split("\n")
        .flatMap((line: string) => {
          const trimmed = line.trim();
          if (!trimmed) return [];

          const ref = trimmed.split(/\s+/)[1] ?? "";
          const match = ref.match(
            new RegExp(`refs/heads/session/${escapeRegex(project.sessionPrefix)}-(\\d+)$`),
          );
          if (!match) return [];

          const parsed = Number.parseInt(match[1], 10);
          return Number.isNaN(parsed) ? [] : [parsed];
        })
        .filter((num: number, index: number, values: number[]) => values.indexOf(num) === index);
    } catch {
      return [];
    }
  }

  async function reserveNextSessionIdentity(
    project: ProjectConfig,
    sessionsDir: string,
  ): Promise<{
    num: number;
    sessionId: string;
    tmuxName: string | undefined;
  }> {
    const usedNumbers = new Set<number>();
    for (const sessionName of [
      ...listMetadata(sessionsDir),
      ...listArchivedSessionIds(sessionsDir),
    ]) {
      const num = getSessionNumber(sessionName, project.sessionPrefix);
      if (num !== undefined) usedNumbers.add(num);
    }
    for (const num of await listRemoteSessionNumbers(project)) {
      usedNumbers.add(num);
    }

    let num = getNextSessionNumber(
      [...usedNumbers].map((value) => `${project.sessionPrefix}-${value}`),
      project.sessionPrefix,
    );
    for (let attempts = 0; attempts < 10_000; attempts++) {
      const sessionId = `${project.sessionPrefix}-${num}`;
      const tmuxName = config.configPath
        ? generateTmuxName(config.configPath, project.sessionPrefix, num)
        : undefined;

      if (!usedNumbers.has(num) && reserveSessionId(sessionsDir, sessionId)) {
        return { num, sessionId, tmuxName };
      }

      usedNumbers.add(num);
      num += 1;
    }

    throw new Error(
      `Failed to reserve session ID after 10000 attempts (prefix: ${project.sessionPrefix})`,
    );
  }

  // Wrappers binding config/registry to imported enrichment helpers
  function resolvePlugins(project: ProjectConfig, agentName?: string) {
    return _resolvePlugins(registry, config, project, agentName);
  }

  function resolveSelectionForSession(
    project: ProjectConfig,
    sessionId: string,
    metadata: Record<string, string>,
  ) {
    return _resolveSelectionForSession(config, project, sessionId, metadata);
  }

  function findSessionRecord(sessionId: SessionId): LocatedSession | null {
    return _findSessionRecord(config, getProjectSessionsDir, sessionId);
  }

  function requireSessionRecord(sessionId: SessionId): LocatedSession {
    return _requireSessionRecord(config, getProjectSessionsDir, sessionId);
  }

  async function ensureHandleAndEnrich(
    session: Session,
    sessionName: string,
    sessionsDir: string,
    project: ProjectConfig,
    effectiveAgentName: string,
    plugins: ReturnType<typeof resolvePlugins>,
    sessionListPromise?: Promise<OpenCodeSessionListEntry[]>,
  ): Promise<void> {
    return _ensureHandleAndEnrich(
      session,
      sessionName,
      sessionsDir,
      project,
      effectiveAgentName,
      plugins,
      config,
      sessionListPromise,
    );
  }

  async function enrichSessionWithRuntimeState(
    session: Session,
    plugins: ReturnType<typeof resolvePlugins>,
    handleFromMetadata: boolean,
  ): Promise<void> {
    return _enrichSessionWithRuntimeState(session, plugins, handleFromMetadata, config);
  }

  // Define methods as local functions so `this` is not needed
  async function spawn(spawnConfig: SessionSpawnConfig): Promise<Session> {
    const project = config.projects[spawnConfig.projectId];
    if (!project) {
      throw new Error(`Unknown project: ${spawnConfig.projectId}`);
    }

    const pause = getProjectPause(project);
    if (pause) {
      throw new Error(
        `Project is paused due to model rate limit until ${pause.until.toISOString()} (${pause.reason}; source: ${pause.sourceSessionId})`,
      );
    }

    const selection = resolveAgentSelection({
      role: "worker",
      project,
      defaults: config.defaults,
      spawnAgentOverride: spawnConfig.agent,
    });
    const plugins = resolvePlugins(project, selection.agentName);
    if (!plugins.runtime) {
      throw new Error(`Runtime plugin '${project.runtime ?? config.defaults.runtime}' not found`);
    }

    if (!plugins.agent) {
      throw new Error(`Agent plugin '${selection.agentName}' not found`);
    }

    // Validate issue exists BEFORE creating any resources
    let resolvedIssue: Issue | undefined;
    if (spawnConfig.issueId && plugins.tracker) {
      try {
        // Fetch and validate the issue exists
        resolvedIssue = await plugins.tracker.getIssue(spawnConfig.issueId, project);
      } catch (err) {
        // Issue fetch failed - determine why
        if (isIssueNotFoundError(err)) {
          // Ad-hoc issue string — proceed without tracker context.
          // Branch will be generated as feat/{issueId} (line 329-331)
        } else {
          // Other error (auth, network, etc) - fail fast
          throw new Error(`Failed to fetch issue ${spawnConfig.issueId}: ${err}`, { cause: err });
        }
      }
    }

    // Get the sessions directory for this project
    const sessionsDir = getProjectSessionsDir(project);

    // Validate and store .origin file (new architecture only)
    if (config.configPath) {
      validateAndStoreOrigin(config.configPath, project.path);
    }

    // Determine session ID — atomically reserve to prevent concurrent collisions
    const { sessionId, tmuxName } = await reserveNextSessionIdentity(project, sessionsDir);

    // Determine branch name — explicit branch always takes priority
    let branch: string;
    if (spawnConfig.branch) {
      branch = spawnConfig.branch;
    } else if (spawnConfig.issueId && plugins.tracker && resolvedIssue) {
      branch = plugins.tracker.branchName(spawnConfig.issueId, project);
    } else if (spawnConfig.issueId) {
      // If the issueId is already branch-safe (e.g. "INT-9999"), use as-is.
      // Otherwise sanitize free-text (e.g. "fix login bug") into a valid slug.
      const id = spawnConfig.issueId;
      const isBranchSafe = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) && !id.includes("..");
      const slug = isBranchSafe
        ? id
        : id
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .slice(0, 60)
            .replace(/^-+|-+$/g, "");
      branch = `feat/${slug || sessionId}`;
    } else {
      branch = `session/${sessionId}`;
    }

    // Create workspace (if workspace plugin is available)
    let workspacePath = project.path;
    if (plugins.workspace) {
      try {
        const wsInfo = await plugins.workspace.create({
          projectId: spawnConfig.projectId,
          project,
          sessionId,
          branch,
        });
        workspacePath = wsInfo.path;

        // Run post-create hooks — clean up workspace on failure
        if (plugins.workspace.postCreate) {
          try {
            await plugins.workspace.postCreate(wsInfo, project);
          } catch (err) {
            if (shouldDestroyWorkspacePath(project, spawnConfig.projectId, workspacePath)) {
              try {
                await plugins.workspace.destroy(workspacePath);
              } catch {
                /* best effort */
              }
            }
            throw err;
          }
        }
      } catch (err) {
        // Clean up reserved session ID on workspace failure
        try {
          deleteMetadata(sessionsDir, sessionId, false);
        } catch {
          /* best effort */
        }
        throw err;
      }
    }

    // Generate prompt with validated issue
    let issueContext: string | undefined;
    if (spawnConfig.issueId && plugins.tracker && resolvedIssue) {
      try {
        issueContext = await plugins.tracker.generatePrompt(spawnConfig.issueId, project);
      } catch {
        // Non-fatal: continue without detailed issue context
        // Silently ignore errors - caller can check if issueContext is undefined
      }
    }

    const composedPrompt = buildPrompt({
      project,
      projectId: spawnConfig.projectId,
      issueId: spawnConfig.issueId,
      issueContext,
      userPrompt: spawnConfig.prompt,
      lineage: spawnConfig.lineage,
      siblings: spawnConfig.siblings,
    });

    // Get agent launch config and create runtime — clean up workspace on failure
    const opencodeIssueSessionStrategy = project.opencodeIssueSessionStrategy ?? "reuse";
    const reusedOpenCodeSessionId =
      plugins.agent.name === "opencode" && spawnConfig.issueId
        ? await resolveOpenCodeSessionReuse({
            sessionsDir,
            criteria: { issueId: spawnConfig.issueId },
            strategy: opencodeIssueSessionStrategy,
          })
        : undefined;
    const agentLaunchConfig = {
      sessionId,
      projectConfig: {
        ...project,
        agentConfig: {
          ...selection.agentConfig,
          ...(reusedOpenCodeSessionId ? { opencodeSessionId: reusedOpenCodeSessionId } : {}),
        },
      },
      issueId: spawnConfig.issueId,
      prompt: composedPrompt,
      permissions: selection.permissions,
      model: selection.model,
      subagent: spawnConfig.subagent ?? selection.subagent,
    };

    let handle: RuntimeHandle;
    try {
      const launchCommand = plugins.agent.getLaunchCommand(agentLaunchConfig);
      const environment = plugins.agent.getEnvironment(agentLaunchConfig);

      handle = await plugins.runtime.create({
        sessionId: tmuxName ?? sessionId, // Use tmux name for runtime if available
        workspacePath,
        launchCommand,
        environment: {
          ...environment,
          AO_SESSION: sessionId,
          AO_DATA_DIR: sessionsDir, // Pass sessions directory (not root dataDir)
          AO_SESSION_NAME: sessionId, // User-facing session name
          ...(tmuxName && { AO_TMUX_NAME: tmuxName }), // Tmux session name if using new arch
        },
      });
    } catch (err) {
      // Clean up workspace and reserved ID if agent config or runtime creation failed
      if (
        plugins.workspace &&
        shouldDestroyWorkspacePath(project, spawnConfig.projectId, workspacePath)
      ) {
        try {
          await plugins.workspace.destroy(workspacePath);
        } catch {
          /* best effort */
        }
      }
      try {
        deleteMetadata(sessionsDir, sessionId, false);
      } catch {
        /* best effort */
      }
      throw err;
    }

    // Write metadata and run post-launch setup — clean up on failure
    const session: Session = {
      id: sessionId,
      projectId: spawnConfig.projectId,
      status: "spawning",
      activity: "active",
      branch,
      issueId: spawnConfig.issueId ?? null,
      pr: null,
      workspacePath,
      runtimeHandle: handle,
      agentInfo: null,
      createdAt: new Date(),
      lastActivityAt: new Date(),
      metadata: {
        ...(reusedOpenCodeSessionId ? { opencodeSessionId: reusedOpenCodeSessionId } : {}),
      },
    };

    try {
      writeMetadata(sessionsDir, sessionId, {
        worktree: workspacePath,
        branch,
        status: "spawning",
        tmuxName, // Store tmux name for mapping
        issue: spawnConfig.issueId,
        project: spawnConfig.projectId,
        agent: selection.agentName, // Persist agent name for lifecycle manager
        createdAt: new Date().toISOString(),
        runtimeHandle: JSON.stringify(handle),
        opencodeSessionId: reusedOpenCodeSessionId,
      });

      if (plugins.agent.postLaunchSetup) {
        await plugins.agent.postLaunchSetup(session);
      }

      if (
        plugins.agent.name === "opencode" &&
        opencodeIssueSessionStrategy === "reuse" &&
        !session.metadata["opencodeSessionId"]
      ) {
        const discovered = await discoverOpenCodeSessionIdByTitle(
          sessionId,
          OPENCODE_INTERACTIVE_DISCOVERY_TIMEOUT_MS,
        );
        if (discovered) {
          session.metadata["opencodeSessionId"] = discovered;
        }
      }

      if (Object.keys(session.metadata || {}).length > 0) {
        updateMetadata(sessionsDir, sessionId, session.metadata);
      }
    } catch (err) {
      // Clean up runtime and workspace on post-launch failure
      try {
        await plugins.runtime.destroy(handle);
      } catch {
        /* best effort */
      }
      if (
        plugins.workspace &&
        shouldDestroyWorkspacePath(project, spawnConfig.projectId, workspacePath)
      ) {
        try {
          await plugins.workspace.destroy(workspacePath);
        } catch {
          /* best effort */
        }
      }
      try {
        deleteMetadata(sessionsDir, sessionId, false);
      } catch {
        /* best effort */
      }
      throw err;
    }

    // Send initial prompt post-launch for agents that need it (e.g. Claude Code
    // exits after -p, so we send the prompt after it starts in interactive mode).
    // This is intentionally outside the try/catch above — a prompt delivery failure
    // should NOT destroy the session. The agent is running; user can retry with `ao send`.
    if (plugins.agent.promptDelivery === "post-launch" && agentLaunchConfig.prompt) {
      try {
        // Wait for agent to start and be ready for input
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        await plugins.runtime.sendMessage(handle, agentLaunchConfig.prompt);
      } catch {
        // Non-fatal: agent is running but didn't receive the initial prompt.
        // User can retry with `ao send`.
      }
    }

    return session;
  }

  async function spawnOrchestrator(orchestratorConfig: OrchestratorSpawnConfig): Promise<Session> {
    const project = config.projects[orchestratorConfig.projectId];
    if (!project) {
      throw new Error(`Unknown project: ${orchestratorConfig.projectId}`);
    }

    const pause = getProjectPause(project);
    if (pause) {
      throw new Error(
        `Project is paused due to model rate limit until ${pause.until.toISOString()} (${pause.reason}; source: ${pause.sourceSessionId})`,
      );
    }

    const selection = resolveAgentSelection({
      role: "orchestrator",
      project,
      defaults: config.defaults,
    });
    const plugins = resolvePlugins(project, selection.agentName);
    if (!plugins.runtime) {
      throw new Error(`Runtime plugin '${project.runtime ?? config.defaults.runtime}' not found`);
    }
    if (!plugins.agent) {
      throw new Error(`Agent plugin '${selection.agentName}' not found`);
    }

    const sessionId = `${project.sessionPrefix}-orchestrator`;
    const orchestratorSessionStrategy = normalizeOrchestratorSessionStrategy(
      project.orchestratorSessionStrategy,
    );

    // Generate tmux name if using new architecture
    let tmuxName: string | undefined;
    if (config.configPath) {
      const hash = generateConfigHash(config.configPath);
      tmuxName = `${hash}-${sessionId}`;
    }

    // Get the sessions directory for this project
    const sessionsDir = getProjectSessionsDir(project);

    // Validate and store .origin file
    if (config.configPath) {
      validateAndStoreOrigin(config.configPath, project.path);
    }

    // Setup agent hooks for automatic metadata updates
    if (plugins.agent.setupWorkspaceHooks) {
      await plugins.agent.setupWorkspaceHooks(project.path, { dataDir: sessionsDir });
    }

    // Write system prompt to a file to avoid shell/tmux truncation.
    // Long prompts (2000+ chars) get mangled when inlined in shell commands
    // via tmux send-keys or paste-buffer. File-based approach is reliable.
    let systemPromptFile: string | undefined;
    if (orchestratorConfig.systemPrompt) {
      const baseDir = getProjectBaseDir(config.configPath, project.path);
      mkdirSync(baseDir, { recursive: true });
      systemPromptFile = join(baseDir, "orchestrator-prompt.md");
      writeFileSync(systemPromptFile, orchestratorConfig.systemPrompt, "utf-8");
    }

    const existingRaw = readMetadataRaw(sessionsDir, sessionId);
    const existingOrchestrator = existingRaw?.["runtimeHandle"]
      ? metadataToSession(sessionId, existingRaw, orchestratorConfig.projectId)
      : null;
    if (existingOrchestrator?.runtimeHandle) {
      const existingAlive = await plugins.runtime
        .isAlive(existingOrchestrator.runtimeHandle)
        .catch(() => false);
      if (existingAlive && orchestratorSessionStrategy === "reuse") {
        const persistedRaw = readMetadataRaw(sessionsDir, sessionId);
        if (persistedRaw?.["runtimeHandle"]) {
          const persisted = metadataToSession(
            sessionId,
            persistedRaw,
            orchestratorConfig.projectId,
          );
          persisted.metadata["orchestratorSessionReused"] = "true";
          return persisted;
        }
        await plugins.runtime.destroy(existingOrchestrator.runtimeHandle).catch(() => undefined);
        deleteMetadata(sessionsDir, sessionId, false);
      }
      if (existingAlive && orchestratorSessionStrategy !== "reuse") {
        await plugins.runtime.destroy(existingOrchestrator.runtimeHandle).catch(() => undefined);
        // Destroy runtime and delete metadata without archive for ignore strategy
        deleteMetadata(sessionsDir, sessionId, false);
      }
      // For dead runtime, delete metadata so reserveSessionId can succeed:
      // - With reuse strategy + opencode: archive to preserve opencodeSessionId for reuse lookup
      // - With non-reuse strategy: delete without archive to respawn fresh
      if (!existingAlive) {
        deleteMetadata(sessionsDir, sessionId, orchestratorSessionStrategy === "reuse");
      }
    }

    // Atomically reserve the session ID before creating any resources.
    // This prevents race conditions where concurrent spawnOrchestrator calls
    // both see no existing session and proceed to create duplicate runtimes.
    let reserved = reserveSessionId(sessionsDir, sessionId);
    if (!reserved) {
      // Reservation failed - another process reserved it first.
      // Check if the session now exists and is alive.
      const concurrentRaw = readMetadataRaw(sessionsDir, sessionId);
      const concurrentSession = concurrentRaw?.["runtimeHandle"]
        ? metadataToSession(sessionId, concurrentRaw, orchestratorConfig.projectId)
        : null;
      if (concurrentSession?.runtimeHandle) {
        const concurrentAlive = await plugins.runtime
          .isAlive(concurrentSession.runtimeHandle)
          .catch(() => false);
        if (concurrentAlive && orchestratorSessionStrategy === "reuse") {
          concurrentSession.metadata["orchestratorSessionReused"] = "true";
          return concurrentSession;
        }
        if (!concurrentAlive) {
          deleteMetadata(sessionsDir, sessionId, orchestratorSessionStrategy === "reuse");
          reserved = reserveSessionId(sessionsDir, sessionId);
        }
      } else {
        reserved = reserveSessionId(sessionsDir, sessionId);
      }
      if (!reserved) {
        throw new Error(`Session ${sessionId} already exists but is not in a reusable state`);
      }
    }

    const reusableOpenCodeSessionId =
      plugins.agent.name === "opencode" && orchestratorSessionStrategy === "reuse"
        ? await resolveOpenCodeSessionReuse({
            sessionsDir,
            criteria: { sessionId },
            strategy: "reuse",
          })
        : undefined;
    if (plugins.agent.name === "opencode" && orchestratorSessionStrategy === "delete") {
      await resolveOpenCodeSessionReuse({
        sessionsDir,
        criteria: { sessionId },
        strategy: "delete",
        includeTitleDiscoveryForSessionId: true,
      });
    }

    // Get agent launch config — uses systemPromptFile, no issue/tracker interaction.
    // Orchestrator ALWAYS gets permissionless mode — it must run ao CLI commands autonomously.
    const agentLaunchConfig = {
      sessionId,
      projectConfig: {
        ...project,
        agentConfig: {
          ...selection.agentConfig,
          permissions: "permissionless" as const,
          ...(reusableOpenCodeSessionId ? { opencodeSessionId: reusableOpenCodeSessionId } : {}),
        },
      },
      permissions: "permissionless" as const,
      model: selection.model,
      systemPromptFile,
      subagent: selection.subagent,
    };

    const launchCommand = plugins.agent.getLaunchCommand(agentLaunchConfig);
    const environment = plugins.agent.getEnvironment(agentLaunchConfig);

    const handle = await plugins.runtime.create({
      sessionId: tmuxName ?? sessionId,
      workspacePath: project.path,
      launchCommand,
      environment: {
        ...environment,
        AO_SESSION: sessionId,
        AO_DATA_DIR: sessionsDir,
        AO_SESSION_NAME: sessionId,
        ...(tmuxName && { AO_TMUX_NAME: tmuxName }),
      },
    });

    // Write metadata and run post-launch setup
    const session: Session = {
      id: sessionId,
      projectId: orchestratorConfig.projectId,
      status: "working",
      activity: "active",
      branch: project.defaultBranch,
      issueId: null,
      pr: null,
      workspacePath: project.path,
      runtimeHandle: handle,
      agentInfo: null,
      createdAt: new Date(),
      lastActivityAt: new Date(),
      metadata: {
        ...(reusableOpenCodeSessionId ? { opencodeSessionId: reusableOpenCodeSessionId } : {}),
      },
    };

    try {
      writeMetadata(sessionsDir, sessionId, {
        worktree: project.path,
        branch: project.defaultBranch,
        status: "working",
        role: "orchestrator",
        tmuxName,
        project: orchestratorConfig.projectId,
        agent: selection.agentName,
        createdAt: new Date().toISOString(),
        runtimeHandle: JSON.stringify(handle),
        opencodeSessionId: reusableOpenCodeSessionId,
      });

      if (plugins.agent.postLaunchSetup) {
        await plugins.agent.postLaunchSetup(session);
      }

      if (
        plugins.agent.name === "opencode" &&
        orchestratorSessionStrategy === "reuse" &&
        !session.metadata["opencodeSessionId"]
      ) {
        const discovered = await discoverOpenCodeSessionIdByTitle(
          sessionId,
          OPENCODE_INTERACTIVE_DISCOVERY_TIMEOUT_MS,
        );
        if (discovered) {
          session.metadata["opencodeSessionId"] = discovered;
        }
      }

      if (Object.keys(session.metadata || {}).length > 0) {
        updateMetadata(sessionsDir, sessionId, session.metadata);
      }
    } catch (err) {
      // Clean up runtime on post-launch failure
      try {
        await plugins.runtime.destroy(handle);
      } catch {
        /* best effort */
      }
      try {
        deleteMetadata(sessionsDir, sessionId, false);
      } catch {
        /* best effort */
      }
      throw err;
    }

    return session;
  }

  async function list(projectId?: string): Promise<Session[]> {
    const allSessions = Object.entries(config.projects).flatMap(([entryProjectId, project]) => {
      if (projectId && entryProjectId !== projectId) return [];
      return loadActiveSessionRecords(getProjectSessionsDir(project)).map((record) => ({
        sessionName: record.sessionName,
        projectId: entryProjectId,
        raw: record.raw,
      }));
    });
    let openCodeSessionListPromise: Promise<OpenCodeSessionListEntry[]> | undefined;

    const tasks = allSessions.map(async ({ sessionName, projectId: sessionProjectId, raw }) => {
      const project = config.projects[sessionProjectId];
      if (!project) return null;

      const sessionsDir = getProjectSessionsDir(project);

      let createdAt: Date | undefined;
      let modifiedAt: Date | undefined;
      try {
        const metaPath = join(sessionsDir, sessionName);
        const stats = statSync(metaPath);
        createdAt = stats.birthtime;
        modifiedAt = stats.mtime;
      } catch {
        // If stat fails, timestamps will fall back to current time
      }

      const session = metadataToSession(sessionName, raw, sessionProjectId, createdAt, modifiedAt);
      const selection = resolveSelectionForSession(project, sessionName, raw);
      const effectiveAgentName = selection.agentName;
      const plugins = resolvePlugins(project, effectiveAgentName);
      const sessionListPromise =
        effectiveAgentName === "opencode"
          ? (openCodeSessionListPromise ??= fetchOpenCodeSessionList())
          : undefined;

      let enrichTimeoutId: ReturnType<typeof setTimeout> | null = null;
      const enrichTimeout = new Promise<void>((resolve) => {
        enrichTimeoutId = setTimeout(resolve, 2_000);
      });
      const enrichPromise = ensureHandleAndEnrich(
        session,
        sessionName,
        sessionsDir,
        project,
        effectiveAgentName,
        plugins,
        sessionListPromise,
      ).catch(() => {});
      try {
        await Promise.race([enrichPromise, enrichTimeout]);
      } finally {
        if (enrichTimeoutId) {
          clearTimeout(enrichTimeoutId);
        }
      }

      return session;
    });

    const resolved = await Promise.all(tasks);
    return resolved.filter((session): session is Session => session !== null);
  }

  async function get(sessionId: SessionId): Promise<Session | null> {
    // Try to find the session in any project's sessions directory
    for (const [projectId, project] of Object.entries(config.projects)) {
      const sessionsDir = getProjectSessionsDir(project);
      const raw = readMetadataRaw(sessionsDir, sessionId);
      if (!raw) continue;

      // Get file timestamps for createdAt/lastActivityAt
      let createdAt: Date | undefined;
      let modifiedAt: Date | undefined;
      try {
        const metaPath = join(sessionsDir, sessionId);
        const stats = statSync(metaPath);
        createdAt = stats.birthtime;
        modifiedAt = stats.mtime;
      } catch {
        // If stat fails, timestamps will fall back to current time
      }

      const repaired = repairSingleSessionMetadataOnRead(sessionsDir, {
        sessionName: sessionId,
        raw,
        modifiedAt,
      });

      const session = metadataToSession(sessionId, repaired.raw, projectId, createdAt, modifiedAt);

      const selection = resolveSelectionForSession(project, sessionId, repaired.raw);
      const effectiveAgentName = selection.agentName;
      const plugins = resolvePlugins(project, effectiveAgentName);
      await ensureHandleAndEnrich(
        session,
        sessionId,
        sessionsDir,
        project,
        effectiveAgentName,
        plugins,
      );

      return session;
    }

    return null;
  }

  async function kill(sessionId: SessionId, options?: { purgeOpenCode?: boolean }): Promise<void> {
    const { raw, sessionsDir, project, projectId } = requireSessionRecord(sessionId);

    const cleanupAgent = resolveSelectionForSession(project, sessionId, raw).agentName;

    // Destroy runtime — prefer handle.runtimeName to find the correct plugin
    if (raw["runtimeHandle"]) {
      const handle = safeJsonParse<RuntimeHandle>(raw["runtimeHandle"]);
      if (handle) {
        const runtimePlugin = registry.get<Runtime>(
          "runtime",
          handle.runtimeName ??
            (project ? (project.runtime ?? config.defaults.runtime) : config.defaults.runtime),
        );
        if (runtimePlugin) {
          try {
            await runtimePlugin.destroy(handle);
          } catch {
            // Runtime might already be gone
          }
        }
      }
    }

    const worktree = raw["worktree"];
    if (worktree && shouldDestroyWorkspacePath(project, projectId, worktree)) {
      const workspacePlugin = project
        ? resolvePlugins(project).workspace
        : registry.get<Workspace>("workspace", config.defaults.workspace);
      if (workspacePlugin) {
        try {
          await workspacePlugin.destroy(worktree);
        } catch {
          // Workspace might already be gone
        }
      }
    }

    let didPurgeOpenCodeSession = false;
    if (options?.purgeOpenCode === true && cleanupAgent === "opencode") {
      const mappedOpenCodeSessionId =
        asValidOpenCodeSessionId(raw["opencodeSessionId"]) ??
        (await discoverOpenCodeSessionIdByTitle(
          sessionId,
          OPENCODE_INTERACTIVE_DISCOVERY_TIMEOUT_MS,
        ));

      if (mappedOpenCodeSessionId) {
        try {
          await deleteOpenCodeSession(mappedOpenCodeSessionId);
          didPurgeOpenCodeSession = true;
        } catch {
          void 0;
        }
      }
    }

    // Archive metadata
    deleteMetadata(sessionsDir, sessionId, true);
    if (didPurgeOpenCodeSession) {
      markArchivedOpenCodeCleanup(sessionsDir, sessionId);
    }
  }

  async function claimPR(
    sessionId: SessionId,
    prRef: string,
    options?: ClaimPROptions,
  ): Promise<ClaimPRResult> {
    const reference = prRef.trim();
    if (!reference) throw new Error("PR reference is required");

    const { raw, sessionsDir, project, projectId } = requireSessionRecord(sessionId);
    if (isOrchestratorSessionRecord(sessionId, raw)) {
      throw new Error(`Session ${sessionId} is an orchestrator session and cannot claim PRs`);
    }

    const plugins = resolvePlugins(
      project,
      resolveSelectionForSession(project, sessionId, raw).agentName,
    );
    const scm = plugins.scm;
    if (!scm?.resolvePR || !scm.checkoutPR) {
      throw new Error(
        `SCM plugin ${project.scm?.plugin ? `"${project.scm.plugin}" ` : ""}does not support claiming existing PRs`,
      );
    }

    const pr = await scm.resolvePR(reference, project);
    const prState = await scm.getPRState(pr);
    if (prState !== PR_STATE.OPEN) {
      throw new Error(`Cannot claim PR #${pr.number} because it is ${prState}`);
    }

    const conflictingSessions = new Set<SessionId>();
    const activeRecords = loadActiveSessionRecords(getProjectSessionsDir(project)).filter(
      (record) => record.sessionName !== sessionId,
    );

    for (const { sessionName, raw: otherRaw } of activeRecords) {
      if (!otherRaw || isOrchestratorSessionRecord(sessionName, otherRaw)) continue;

      const samePr = otherRaw["pr"] === pr.url;
      const sameBranch =
        otherRaw["branch"] === pr.branch && (otherRaw["prAutoDetect"] ?? "on") !== "off";

      if (samePr || sameBranch) {
        conflictingSessions.add(sessionName);
      }
    }

    const takenOverFrom = [...conflictingSessions];

    const workspacePath = raw["worktree"];
    if (!workspacePath) {
      throw new Error(`Session ${sessionId} has no workspace to check out PR #${pr.number}`);
    }

    const branchChanged = await scm.checkoutPR(pr, workspacePath);

    updateMetadata(sessionsDir, sessionId, {
      pr: pr.url,
      status: "pr_open",
      branch: pr.branch,
      prAutoDetect: "",
    });

    for (const previousSessionId of takenOverFrom) {
      const previousRaw = readMetadataRaw(sessionsDir, previousSessionId);
      if (!previousRaw) continue;

      updateMetadata(sessionsDir, previousSessionId, {
        pr: "",
        prAutoDetect: "off",
        ...(PR_TRACKING_STATUSES.has(previousRaw["status"] ?? "") ? { status: "working" } : {}),
      });
    }

    let githubAssigned = false;
    let githubAssignmentError: string | undefined;
    if (options?.assignOnGithub) {
      if (!scm.assignPRToCurrentUser) {
        githubAssignmentError = `SCM plugin "${scm.name}" does not support assigning PRs`;
      } else {
        try {
          await scm.assignPRToCurrentUser(pr);
          githubAssigned = true;
        } catch (err) {
          githubAssignmentError = err instanceof Error ? err.message : String(err);
        }
      }
    }

    return {
      sessionId,
      projectId,
      pr,
      branchChanged,
      githubAssigned,
      githubAssignmentError,
      takenOverFrom,
    };
  }

  async function remap(sessionId: SessionId, force = false): Promise<string> {
    const { raw, sessionsDir, project } = requireSessionRecord(sessionId);

    const selection = resolveSelectionForSession(project, sessionId, raw);
    const selectedAgent = selection.agentName;
    if (selectedAgent !== "opencode") {
      throw new Error(`Session ${sessionId} is not using the opencode agent`);
    }

    const mapped = asValidOpenCodeSessionId(raw["opencodeSessionId"]);
    const discovered = force
      ? await discoverOpenCodeSessionIdByTitle(sessionId, OPENCODE_INTERACTIVE_DISCOVERY_TIMEOUT_MS)
      : (mapped ??
        (await discoverOpenCodeSessionIdByTitle(
          sessionId,
          OPENCODE_INTERACTIVE_DISCOVERY_TIMEOUT_MS,
        )));
    if (!discovered) {
      throw new Error(`OpenCode session mapping is missing for ${sessionId}`);
    }

    updateMetadata(sessionsDir, sessionId, { opencodeSessionId: discovered });
    return discovered;
  }

  // Wire up extracted modules with closured deps
  const restore = createRestore({
    config,
    registry,
    findSessionRecord,
    getProjectSessionsDir,
    resolvePlugins,
    resolveSelectionForSession,
    enrichSessionWithRuntimeState,
  });

  const send = createSend({
    config,
    registry,
    getSession: get,
    restoreSession: restore,
    requireSessionRecord,
    resolveSelectionForSession,
    getProjectPause,
  });

  const cleanup = createCleanup({
    config,
    listSessions: list,
    killSession: kill,
    resolvePlugins,
    resolveSelectionForSession,
    getProjectSessionsDir,
  });

  return { spawn, spawnOrchestrator, restore, list, get, kill, cleanup, send, claimPR, remap };
}
