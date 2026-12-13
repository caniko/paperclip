import type { AdapterSessionCodec } from "@paperclipai/adapter-utils";
import { readT3Options } from "./options.js";

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalize(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const threadId = readNonEmptyString(record.threadId);
  if (!threadId) return null;
  const cwd = readNonEmptyString(record.cwd);
  const provider = readNonEmptyString(record.provider);
  const model = readNonEmptyString(record.model);
  const options = readT3Options(record.options);
  if (options === null || (options && (!provider || !model))) return null;
  const { projectId, projectUpdatedAt, runId, admittedRunId } = record;
  return {
    threadId,
    ...(cwd ? { cwd } : {}),
    ...(provider && model ? { provider, model } : {}),
    ...(options ? { options } : {}),
    ...(typeof runId === "string" && runId ? { runId } : {}),
    ...(typeof admittedRunId === "string" && admittedRunId ? { admittedRunId } : {}),
    ...(typeof projectId === "string" && projectId && typeof projectUpdatedAt === "string" && projectUpdatedAt
      ? { projectId, projectUpdatedAt } : {}),
  };
}

export const sessionCodec: AdapterSessionCodec = {
  deserialize: normalize,
  serialize: normalize,
  getDisplayId: (params) => readNonEmptyString(params?.threadId),
};

export { execute } from "./execute.js";
export { testEnvironment } from "./test.js";
export { parseT3RunResult } from "./parse.js";
export { canonicalT3Workspace } from "./workspace.js";
export { confirmRefusedStart, inspectPinnedThread, pinnedNativeHomeEnv, recoverPaperclipAdmission, stopNativeThread } from "./native-rpc.js";
export { nativeProduct } from "./admission.js";
