/**
 * Session Config Helpers — pure path/config utility functions.
 *
 * Extracted from session-manager.ts. All functions are stateless;
 * configPath and project are passed as parameters.
 */

import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";
import {
  type Session,
  type SessionId,
  type ProjectConfig,
} from "./types.js";
import {
  getSessionsDir,
  getWorktreesDir,
} from "./paths.js";
import { readMetadataRaw } from "./metadata.js";
import {
  GLOBAL_PAUSE_REASON_KEY,
  GLOBAL_PAUSE_SOURCE_KEY,
  GLOBAL_PAUSE_UNTIL_KEY,
  parsePauseUntil,
} from "./global-pause.js";
import { sessionFromMetadata } from "./utils/session-from-metadata.js";

/** Get the sessions directory for a project. */
export function getProjectSessionsDir(configPath: string, project: ProjectConfig): string {
  return getSessionsDir(configPath, project.path);
}

/** Check if a project is currently paused (e.g. model rate limit). */
export function getProjectPause(
  configPath: string,
  project: ProjectConfig,
): {
  until: Date;
  reason: string;
  sourceSessionId: string;
} | null {
  const sessionsDir = getProjectSessionsDir(configPath, project);
  const orchestratorId = `${project.sessionPrefix}-orchestrator`;
  const orchestratorRaw = readMetadataRaw(sessionsDir, orchestratorId);
  if (!orchestratorRaw) return null;

  const until = parsePauseUntil(orchestratorRaw[GLOBAL_PAUSE_UNTIL_KEY]);
  if (!until) return null;
  if (until.getTime() <= Date.now()) return null;

  return {
    until,
    reason: orchestratorRaw[GLOBAL_PAUSE_REASON_KEY] ?? "Model rate limit reached",
    sourceSessionId: orchestratorRaw[GLOBAL_PAUSE_SOURCE_KEY] ?? "unknown",
  };
}

export function normalizePath(path: string): string {
  return resolve(path).replace(/\/$/, "");
}

export function isPathInside(path: string, parentPath: string): boolean {
  const normalizedPath = normalizePath(path);
  const normalizedParent = normalizePath(parentPath);
  return normalizedPath === normalizedParent || normalizedPath.startsWith(`${normalizedParent}/`);
}

export function getManagedWorkspaceRoots(
  configPath: string,
  project: ProjectConfig,
  projectId?: string,
): string[] {
  const roots = [getWorktreesDir(configPath, project.path)];
  const legacyIds = new Set<string>();
  if (projectId) {
    legacyIds.add(projectId);
  }
  legacyIds.add(basename(project.path));

  for (const id of legacyIds) {
    roots.push(join(homedir(), ".worktrees", id));
  }

  return roots;
}

export function shouldDestroyWorkspacePath(
  configPath: string,
  project: ProjectConfig | undefined,
  projectId: string | undefined,
  workspacePath: string,
): boolean {
  if (!project) return false;
  if (normalizePath(workspacePath) === normalizePath(project.path)) return false;

  const roots = getManagedWorkspaceRoots(configPath, project, projectId);
  return roots.some((root) => isPathInside(workspacePath, root));
}

/** Reconstruct a Session object from raw metadata key=value pairs. */
export function metadataToSession(
  sessionId: SessionId,
  meta: Record<string, string>,
  projectId: string,
  createdAt?: Date,
  modifiedAt?: Date,
): Session {
  return sessionFromMetadata(sessionId, meta, {
    projectId,
    createdAt,
    lastActivityAt: modifiedAt ?? new Date(),
  });
}
