/**
 * Session Metadata Repair — on-read consistency fixes for session metadata.
 *
 * Extracted from session-manager.ts. Functions accept sessionsDir as a parameter.
 */

import { existsSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { isOrchestratorSession } from "./types.js";
import type { ProjectConfig } from "./types.js";
import {
  readMetadataRaw,
  updateMetadata,
  listMetadata,
} from "./metadata.js";

export const PR_TRACKING_STATUSES: ReadonlySet<string> = new Set([
  "pr_open",
  "ci_failed",
  "review_pending",
  "changes_requested",
  "approved",
  "mergeable",
]);

export const STALE_PR_OWNERSHIP_STATUSES: ReadonlySet<string> = new Set([
  ...PR_TRACKING_STATUSES,
  "merged",
]);

export interface ActiveSessionRecord {
  sessionName: string;
  raw: Record<string, string>;
  modifiedAt?: Date;
}

export function isOrchestratorSessionRecord(
  sessionId: string,
  raw: Record<string, string> | null | undefined,
): boolean {
  if (!raw) return false;
  return raw["role"] === "orchestrator" || sessionId.endsWith("-orchestrator");
}

export function isCleanupProtectedSession(
  project: ProjectConfig,
  sessionId: string,
  metadata?: Record<string, string> | null,
): boolean {
  const canonicalOrchestratorId = `${project.sessionPrefix}-orchestrator`;
  return (
    sessionId === canonicalOrchestratorId ||
    isOrchestratorSession({ id: sessionId, metadata: metadata ?? undefined })
  );
}

export function applyMetadataUpdatesToRaw(
  raw: Record<string, string>,
  updates: Partial<Record<string, string>>,
): Record<string, string> {
  let next = { ...raw };
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) continue;
    if (value === "") {
      const { [key]: _removed, ...rest } = next;
      void _removed;
      next = rest;
      continue;
    }
    next[key] = value;
  }
  return next;
}

export function updateMetadataPreservingMtime(
  sessionsDir: string,
  sessionName: string,
  updates: Partial<Record<string, string>>,
  modifiedAt?: Date,
): void {
  const metaPath = join(sessionsDir, sessionName);
  let preservedMtime = modifiedAt;
  if (!preservedMtime) {
    try {
      preservedMtime = statSync(metaPath).mtime;
    } catch {
      preservedMtime = undefined;
    }
  }

  updateMetadata(sessionsDir, sessionName, updates);

  if (!preservedMtime) return;
  try {
    utimesSync(metaPath, preservedMtime, preservedMtime);
  } catch {
    void 0;
  }
}

export function repairSingleSessionMetadataOnRead(
  sessionsDir: string,
  record: ActiveSessionRecord,
): ActiveSessionRecord {
  const repaired = { ...record, raw: { ...record.raw } };
  if (!isOrchestratorSessionRecord(repaired.sessionName, repaired.raw)) {
    return repaired;
  }

  const updates: Partial<Record<string, string>> = {};
  if (repaired.raw["role"] !== "orchestrator") {
    updates["role"] = "orchestrator";
  }
  if (repaired.raw["pr"]) {
    updates["pr"] = "";
  }
  if (repaired.raw["prAutoDetect"] !== "off") {
    updates["prAutoDetect"] = "off";
  }
  if (STALE_PR_OWNERSHIP_STATUSES.has(repaired.raw["status"] ?? "")) {
    updates["status"] = "working";
  }

  if (Object.keys(updates).length > 0) {
    updateMetadataPreservingMtime(
      sessionsDir,
      repaired.sessionName,
      updates,
      repaired.modifiedAt,
    );
    repaired.raw = applyMetadataUpdatesToRaw(repaired.raw, updates);
  }

  return repaired;
}

function sessionMetadataTimestamp(record: ActiveSessionRecord): number {
  const metadataTimestamp = Date.parse(record.raw["restoredAt"] ?? record.raw["createdAt"] ?? "");
  if (record.modifiedAt) return record.modifiedAt.getTime();
  return Number.isNaN(metadataTimestamp) ? 0 : metadataTimestamp;
}

export function repairSessionMetadataOnRead(
  sessionsDir: string,
  records: ActiveSessionRecord[],
): ActiveSessionRecord[] {
  const repaired = records.map((record) => ({ ...record, raw: { ...record.raw } }));
  const duplicatePRAttachments = new Map<string, ActiveSessionRecord[]>();

  for (const record of repaired) {
    if (isOrchestratorSessionRecord(record.sessionName, record.raw)) {
      record.raw = repairSingleSessionMetadataOnRead(sessionsDir, record).raw;
      continue;
    }

    const prUrl = record.raw["pr"];
    if (!prUrl) continue;

    const attached = duplicatePRAttachments.get(prUrl) ?? [];
    attached.push(record);
    duplicatePRAttachments.set(prUrl, attached);
  }

  for (const attachedRecords of duplicatePRAttachments.values()) {
    if (attachedRecords.length < 2) continue;

    const [owner, ...staleRecords] = [...attachedRecords].sort((a, b) => {
      const trackingDiff =
        Number(PR_TRACKING_STATUSES.has(b.raw["status"] ?? "")) -
        Number(PR_TRACKING_STATUSES.has(a.raw["status"] ?? ""));
      if (trackingDiff !== 0) return trackingDiff;

      const timestampDiff = sessionMetadataTimestamp(b) - sessionMetadataTimestamp(a);
      if (timestampDiff !== 0) return timestampDiff;

      return b.sessionName.localeCompare(a.sessionName);
    });

    void owner;

    for (const record of staleRecords) {
      const updates: Partial<Record<string, string>> = {
        pr: "",
        prAutoDetect: "off",
        ...(PR_TRACKING_STATUSES.has(record.raw["status"] ?? "") ? { status: "working" } : {}),
      };
      updateMetadataPreservingMtime(sessionsDir, record.sessionName, updates, record.modifiedAt);
      record.raw = applyMetadataUpdatesToRaw(record.raw, updates);
    }
  }

  return repaired;
}

export function loadActiveSessionRecords(sessionsDir: string): ActiveSessionRecord[] {
  if (!existsSync(sessionsDir)) return [];

  const records = listMetadata(sessionsDir).flatMap((sessionName) => {
    const raw = readMetadataRaw(sessionsDir, sessionName);
    if (!raw) return [];

    let modifiedAt: Date | undefined;
    try {
      modifiedAt = statSync(join(sessionsDir, sessionName)).mtime;
    } catch {
      void 0;
    }

    return [{ sessionName, raw, modifiedAt } satisfies ActiveSessionRecord];
  });

  return repairSessionMetadataOnRead(sessionsDir, records);
}
