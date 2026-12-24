import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import type { ToolCall, ToolMessage } from "@odin/shared";

import { ToolRegistry } from "./registry";
import type { PermissionManager } from "@odin/runtime";

export interface ToolExecutorOptions {
  maxBytes?: number;
  maxLines?: number;
  logDir?: string;
}

export const DEFAULT_MAX_BYTES = 50 * 1024; // 50KB
export const DEFAULT_MAX_LINES = 1000;
const DEFAULT_LOG_DIR = ".odin/tmp";
const MAX_LOG_ID_PREFIX_LENGTH = 120;
const MAX_LOG_WRITE_ATTEMPTS = 100;
const MAX_ENVELOPE_TIGHTEN_ITERATIONS = 16;
const WINDOWS_RESERVED_DEVICE_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

interface TruncateResult {
  truncated: boolean;
  preview: string;
  totalLines: number;
  totalBytes: number;
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function validateLimitOption(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(
      `${name} must be a non-negative finite integer (received ${value})`,
    );
  }
  return value === 0 ? 0 : value;
}

function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 && bytes % 1024 === 0) {
    return `${bytes / 1024}KB`;
  }
  return `${bytes} bytes`;
}

export function sanitizeLogId(toolCallId: string): string {
  if (toolCallId.trim().length === 0) {
    const hash = createHash("sha256")
      .update(toolCallId)
      .digest("hex")
      .slice(0, 8);
    return `unnamed-call-${hash}`;
  }
  const rawId = toolCallId;
  const sanitized = rawId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const isReservedDot = sanitized === "." || sanitized === "..";
  const dotIndex = sanitized.indexOf(".");
  const baseName = dotIndex === -1 ? sanitized : sanitized.slice(0, dotIndex);
  const isWindowsReserved = WINDOWS_RESERVED_DEVICE_RE.test(baseName);
  if (
    !isReservedDot &&
    !isWindowsReserved &&
    sanitized === rawId &&
    sanitized.length <= MAX_LOG_ID_PREFIX_LENGTH
  ) {
    return sanitized;
  }
  const prefix = isReservedDot
    ? "_"
    : isWindowsReserved
      ? `_${sanitized}`.slice(0, MAX_LOG_ID_PREFIX_LENGTH)
      : sanitized.slice(0, MAX_LOG_ID_PREFIX_LENGTH);
  const hash = createHash("sha256").update(rawId).digest("hex").slice(0, 8);
  return `${prefix}-${hash}`;
}

function sliceUtf8ToBytes(content: string, maxBytes: number): string {
  const limit = Math.floor(maxBytes);
  if (!Number.isFinite(limit) || limit <= 0 || content.length === 0) {
    return "";
  }
  let candidate = content;
  if (candidate.length > limit + 1) {
    let cut = limit + 1;
    const lastCodeUnit = candidate.charCodeAt(cut - 1);
    if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
      cut--;
    }
    candidate = candidate.slice(0, cut);
  }
  const buf = Buffer.from(candidate, "utf-8");
  if (buf.length <= limit) {
    return candidate;
  }
  let end = limit;
  while (end > 0) {
    const byte = buf[end];
    if (byte === undefined || (byte & 0xc0) !== 0x80) {
      break;
    }
    end--;
  }
  return buf.subarray(0, end).toString("utf-8");
}

function serializedPayloadBytes(value: string): number {
  return Buffer.byteLength(JSON.stringify(value), "utf-8") - 2;
}

function countRawLines(content: string): number {
  return content.length === 0 ? 0 : content.split("\n").length;
}

function computeWaterFillCap(a: number, b: number, budget: number): number {
  if (budget <= 0) {
    return 0;
  }
  const low = Math.min(a, b);
  const high = Math.max(a, b);
  if (low + high <= budget) {
    return high;
  }
  if (low * 2 <= budget) {
    return budget - low;
  }
  return Math.floor(budget / 2);
}

function fitPreviewToSerializedBytes(
  preview: string,
  maxSerializedPayloadBytes: number,
): string {
  if (maxSerializedPayloadBytes <= 0 || preview.length === 0) {
    return "";
  }
  if (serializedPayloadBytes(preview) <= maxSerializedPayloadBytes) {
    return preview;
  }
  let low = 0;
  let high = Math.min(
    Buffer.byteLength(preview, "utf-8"),
    maxSerializedPayloadBytes,
  );
  let best = "";
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = sliceUtf8ToBytes(preview, mid);
    if (serializedPayloadBytes(candidate) <= maxSerializedPayloadBytes) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function truncateToLimits(
  content: string,
  maxBytes: number = DEFAULT_MAX_BYTES,
  maxLines: number = DEFAULT_MAX_LINES,
): TruncateResult {
  if (content.length === 0) {
    return {
      truncated: false,
      preview: "",
      totalLines: 0,
      totalBytes: 0,
    };
  }

  const lines = content.split("\n");
  const totalLines = lines.length;
  const totalBytes = Buffer.byteLength(content, "utf-8");

  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      truncated: false,
      preview: content,
      totalLines,
      totalBytes,
    };
  }

  let preview = maxLines <= 0 ? "" : lines.slice(0, maxLines).join("\n");
  if (
    preview.length > maxBytes ||
    Buffer.byteLength(preview, "utf-8") > maxBytes
  ) {
    preview = sliceUtf8ToBytes(preview, maxBytes);
  }

  return {
    truncated: true,
    preview,
    totalLines,
    totalBytes,
  };
}

function cleanLogDirectory(logDir: string): string {
  const stripped = logDir.replace(/[/\\]+$/, "");
  if (stripped.length === 0) {
    return logDir.length > 0 ? logDir[0]! : DEFAULT_LOG_DIR;
  }
  return /^[a-zA-Z]:$/.test(stripped) ? `${stripped}${path.sep}` : stripped;
}

function formatLogDisplayPath(cleanDir: string, fileName: string): string {
  const normalizedDir = cleanDir.replace(/\\/g, "/");
  return normalizedDir.endsWith("/")
    ? `${normalizedDir}${fileName}`
    : `${normalizedDir}/${fileName}`;
}

function tryParseStructuredJson(content: string): object | null {
  const trimmed = content.trim();
  if (
    (!trimmed.startsWith("{") || !trimmed.endsWith("}")) &&
    (!trimmed.startsWith("[") || !trimmed.endsWith("]"))
  ) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

interface BashEnvelope {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function isBashEnvelope(value: object): value is BashEnvelope {
  if (Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value);
  if (keys.length !== 3) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    Object.prototype.hasOwnProperty.call(record, "stdout") &&
    Object.prototype.hasOwnProperty.call(record, "stderr") &&
    Object.prototype.hasOwnProperty.call(record, "exitCode") &&
    typeof record.stdout === "string" &&
    typeof record.stderr === "string" &&
    typeof record.exitCode === "number" &&
    Number.isFinite(record.exitCode)
  );
}

export function isStructuredJson(content: string): boolean {
  return tryParseStructuredJson(content) !== null;
}

export interface ToolCallbacks {
  onEvent?(
    event:
      | { phase: "start"; id: string; toolName: string }
      | { phase: "event"; id: string; toolName: string; payload: unknown }
      | { phase: "end"; id: string; toolName: string },
  ): void;
}
export interface ToolExecutionContext {
  readonly registry: ToolRegistry;
  readonly permissions: PermissionManager;
  readonly callbacks?: ToolCallbacks;
}

interface BashFieldState {
  readonly original: string;
  readonly suffix: string;
  readonly totalLines: number;
  readonly totalBytes: number;
  preview: string;
  notice: string | null;
}

export class ToolExecutor {
  private readonly maxBytes: number;
  private readonly maxLines: number;
  private readonly logDir: string;

  constructor(options: ToolExecutorOptions = {}) {
    this.maxBytes = validateLimitOption(
      "maxBytes",
      options.maxBytes ?? DEFAULT_MAX_BYTES,
    );
    this.maxLines = validateLimitOption(
      "maxLines",
      options.maxLines ?? DEFAULT_MAX_LINES,
    );
    this.logDir = options.logDir ?? DEFAULT_LOG_DIR;
  }

  private async saveLogAndBuildNotice(
    content: string,
    totalLines: number,
    totalBytes: number,
    toolCallId: string,
    suffix = "",
  ): Promise<string> {
    const cleanLogDir = cleanLogDirectory(this.logDir);
    const safeId = sanitizeLogId(toolCallId);
    const baseFileName = `${safeId}${suffix}.log`;
    let normalizedLogPath = formatLogDisplayPath(cleanLogDir, baseFileName);

    let logSaveError: string | undefined;
    let gitignoreWarning: string | undefined;
    try {
      await fs.mkdir(cleanLogDir, { recursive: true });
      try {
        const gitignorePath = path.join(cleanLogDir, ".gitignore");
        await fs.writeFile(gitignorePath, "*\n", { flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          gitignoreWarning = `warning: failed to create .gitignore (${formatErrorMessage(error)})`;
        }
      }

      for (let attempt = 1; attempt <= MAX_LOG_WRITE_ATTEMPTS; attempt++) {
        const candidateFileName =
          attempt === 1
            ? baseFileName
            : `${safeId}${suffix}-${attempt}.log`;
        const candidateFilePath = path.join(cleanLogDir, candidateFileName);
        try {
          await fs.writeFile(candidateFilePath, content, {
            flag: "wx",
            encoding: "utf-8",
          });
          normalizedLogPath = formatLogDisplayPath(
            cleanLogDir,
            candidateFileName,
          );
          logSaveError = undefined;
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            logSaveError = `exceeded ${MAX_LOG_WRITE_ATTEMPTS} unique filename attempts`;
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      logSaveError = formatErrorMessage(error);
    }

    const saveStatus = logSaveError
      ? `Failed to save full output to ${normalizedLogPath}: ${logSaveError}`
      : `Full output saved to: ${normalizedLogPath}${gitignoreWarning ? ` (${gitignoreWarning})` : ""}`;

    const limitDescription = `${formatByteLimit(this.maxBytes)} or ${this.maxLines} lines`;
    return `\n\n[Output truncated: exceeded size limit (${limitDescription}). Original size: ${totalLines} lines, ${totalBytes} bytes (${(totalBytes / 1024).toFixed(1)}KB). ${saveStatus}]`;
  }

  private async createBashFieldState(
    content: string,
    toolCallId: string,
    suffix: string,
  ): Promise<BashFieldState> {
    const truncated = truncateToLimits(content, this.maxBytes, this.maxLines);
    const notice = truncated.truncated
      ? await this.saveLogAndBuildNotice(
          content,
          truncated.totalLines,
          truncated.totalBytes,
          toolCallId,
          suffix,
        )
      : null;
    return {
      original: content,
      suffix,
      totalLines: truncated.totalLines,
      totalBytes: truncated.totalBytes,
      preview: truncated.preview,
      notice,
    };
  }

  private async ensureFieldNotice(
    field: BashFieldState,
    toolCallId: string,
  ): Promise<void> {
    if (field.notice === null) {
      field.notice = await this.saveLogAndBuildNotice(
        field.original,
        field.totalLines,
        field.totalBytes,
        toolCallId,
        field.suffix,
      );
    }
  }

  private async guardBashEnvelope(
    parsed: BashEnvelope,
    rawContent: string,
    toolCallId: string,
    initialTruncated: boolean,
  ): Promise<string> {
    const stdout = await this.createBashFieldState(
      parsed.stdout,
      toolCallId,
      "-stdout",
    );
    const stderr = await this.createBashFieldState(
      parsed.stderr,
      toolCallId,
      "-stderr",
    );

    const fields: [BashFieldState, BashFieldState] = [stdout, stderr];

    const combinedPreviewLines =
      countRawLines(stdout.preview) + countRawLines(stderr.preview);
    if (combinedPreviewLines > this.maxLines) {
      const lineCap = computeWaterFillCap(
        countRawLines(stdout.preview),
        countRawLines(stderr.preview),
        this.maxLines,
      );
      for (const field of fields) {
        if (countRawLines(field.preview) > lineCap) {
          await this.ensureFieldNotice(field, toolCallId);
          field.preview =
            lineCap <= 0
              ? ""
              : field.preview.split("\n").slice(0, lineCap).join("\n");
        }
      }
    }

    const baseEnvelopeBytes = Buffer.byteLength(
      JSON.stringify({ ...parsed, stdout: "", stderr: "" }),
      "utf-8",
    );

    for (let i = 0; i < MAX_ENVELOPE_TIGHTEN_ITERATIONS; i++) {
      const stdoutNoticeBytes =
        stdout.notice !== null ? serializedPayloadBytes(stdout.notice) : 0;
      const stderrNoticeBytes =
        stderr.notice !== null ? serializedPayloadBytes(stderr.notice) : 0;
      const availableForPreviews =
        this.maxBytes -
        baseEnvelopeBytes -
        stdoutNoticeBytes -
        stderrNoticeBytes;

      const stdoutPayloadBytes = serializedPayloadBytes(stdout.preview);
      const stderrPayloadBytes = serializedPayloadBytes(stderr.preview);
      if (stdoutPayloadBytes + stderrPayloadBytes <= availableForPreviews) {
        break;
      }

      const byteCap = computeWaterFillCap(
        stdoutPayloadBytes,
        stderrPayloadBytes,
        availableForPreviews,
      );

      const fieldSizes = [
        [stdout, stdoutPayloadBytes],
        [stderr, stderrPayloadBytes],
      ] as const;

      let addedNotice = false;
      for (const [field, payloadBytes] of fieldSizes) {
        if (payloadBytes > byteCap && field.notice === null) {
          await this.ensureFieldNotice(field, toolCallId);
          addedNotice = true;
        }
      }
      if (addedNotice) {
        continue;
      }

      let shrank = false;
      for (const [field, payloadBytes] of fieldSizes) {
        if (payloadBytes > byteCap) {
          const nextPreview = fitPreviewToSerializedBytes(
            field.preview,
            byteCap,
          );
          if (nextPreview !== field.preview) {
            field.preview = nextPreview;
            shrank = true;
          }
        }
      }
      if (!shrank) {
        break;
      }
    }

    if (stdout.notice === null && stderr.notice === null) {
      return initialTruncated ? JSON.stringify(parsed) : rawContent;
    }

    return JSON.stringify({
      ...parsed,
      stdout: stdout.preview + (stdout.notice ?? ""),
      stderr: stderr.preview + (stderr.notice ?? ""),
    });
  }

  public async applySizeGuard(
    content: string,
    toolCallId: string,
    toolName?: string,
  ): Promise<string> {
    if (typeof content !== "string" || content.length === 0) {
      return content;
    }

    const initial = truncateToLimits(content, this.maxBytes, this.maxLines);

    if (toolName === "bash") {
      const parsed = tryParseStructuredJson(content);
      if (parsed !== null && isBashEnvelope(parsed)) {
        return this.guardBashEnvelope(
          parsed,
          content,
          toolCallId,
          initial.truncated,
        );
      }
    }

    // Small results or results at boundary stay byte-identical
    if (!initial.truncated) {
      return content;
    }

    const parsed = tryParseStructuredJson(content);
    if (parsed !== null) {
      // Structured/JSON tool results must never be truncated in a way that breaks their schema
      return content;
    }

    const notice = await this.saveLogAndBuildNotice(
      content,
      initial.totalLines,
      initial.totalBytes,
      toolCallId,
    );
    return initial.preview + notice;
  }

  private async executeSingle(
    call: ToolCall,
    context: ToolExecutionContext,
  ): Promise<ToolMessage> {
    try {
      const tool = context.registry.get(call.name);
      if (!tool) {
        return {
          role: "tool",
          toolCallId: call.id,
          content: `Error: Tool '${call.name}' not found.`,
        };
      }

      const decision = await context.permissions.request({
        tool: call.name,
        input: call.input,
      });

      if (decision === "deny") {
        return {
          role: "tool",
          toolCallId: call.id,
          content: "Execution denied by user.",
        };
      }

      context.callbacks?.onEvent?.({
        phase: "start",
        id: call.id,
        toolName: call.name,
      });

      const result = await tool.execute(call.input, {
        onEvent: (event: unknown) =>
          context.callbacks?.onEvent?.({
            phase: "event",
            id: call.id,
            toolName: call.name,
            payload: event,
          }),
      });

      const content = await this.applySizeGuard(
        result.content,
        call.id,
        call.name,
      );

      const message: ToolMessage = {
        role: "tool",
        toolCallId: call.id,
        content,
      };

      return message;
    } catch (error) {
      const rawErrorMessage = `Error executing tool: ${formatErrorMessage(error)}`;
      const errorMessage = await this.applySizeGuard(
        rawErrorMessage,
        call.id,
        call.name,
      );

      return {
        role: "tool",
        toolCallId: call.id,
        content: errorMessage,
      };
    } finally {
      context.callbacks?.onEvent?.({
        phase: "end",
        id: call.id,
        toolName: call.name,
      });
    }
  }

  async execute(
    calls: ToolCall[],
    context: ToolExecutionContext,
  ): Promise<ToolMessage[]> {
    const results: ToolMessage[] = new Array(calls.length);
    const parallelPromises: Promise<void>[] = [];

    // 1. Queue Parallel Calls
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i]!;
      const tool = context.registry.get(call.name);

      if (tool?.executionMode === "parallel") {
        parallelPromises.push(
          this.executeSingle(call, context).then((res) => {
            results[i] = res;
          }),
        );
      }
    }

    // 2. Await all Parallel Calls simultaneously
    await Promise.all(parallelPromises);

    // 3. Execute Serial Calls sequentially
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i]!;
      const tool = context.registry.get(call.name);

      if (!tool || tool.executionMode !== "parallel") {
        results[i] = await this.executeSingle(call, context);
      }
    }

    return results;
  }
}
