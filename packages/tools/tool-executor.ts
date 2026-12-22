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
export const DEFAULT_LOG_DIR = ".odin/tmp";
const MAX_LOG_ID_PREFIX_LENGTH = 120;

export interface TruncateResult {
  truncated: boolean;
  preview: string;
  totalLines: number;
  totalBytes: number;
}

export function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 && bytes % 1024 === 0) {
    return `${bytes / 1024}KB`;
  }
  return `${bytes} bytes`;
}

export function sanitizeLogId(toolCallId: string): string {
  const rawId = toolCallId || "unknown";
  const sanitized = rawId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const isReservedDot = sanitized === "." || sanitized === "..";
  if (
    !isReservedDot &&
    sanitized === rawId &&
    sanitized.length <= MAX_LOG_ID_PREFIX_LENGTH
  ) {
    return sanitized;
  }
  const prefix = isReservedDot
    ? "_"
    : sanitized.slice(0, MAX_LOG_ID_PREFIX_LENGTH);
  const hash = createHash("sha256").update(rawId).digest("hex").slice(0, 8);
  return `${prefix}-${hash}`;
}

export function truncateToLimits(
  content: string,
  maxBytes: number = DEFAULT_MAX_BYTES,
  maxLines: number = DEFAULT_MAX_LINES,
): TruncateResult {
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

  let preview = lines.slice(0, maxLines).join("\n");
  if (Buffer.byteLength(preview, "utf-8") > maxBytes) {
    if (maxBytes <= 0) {
      preview = "";
    } else {
      const buf = Buffer.from(preview, "utf-8");
      let end = maxBytes;
      while (end > 0) {
        const byte = buf[end];
        if (byte === undefined || (byte & 0xc0) !== 0x80) {
          break;
        }
        end--;
      }
      preview = buf.subarray(0, end).toString("utf-8");
    }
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

function isBashEnvelope(
  value: object,
): value is Record<string, unknown> & {
  stdout: string;
  stderr: string;
  exitCode: number;
} {
  if (Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.stdout === "string" &&
    typeof record.stderr === "string" &&
    typeof record.exitCode === "number"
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

export class ToolExecutor {
  private readonly maxBytes: number;
  private readonly maxLines: number;
  private readonly logDir: string;

  constructor(options: ToolExecutorOptions = {}) {
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
    this.logDir = options.logDir ?? DEFAULT_LOG_DIR;
  }

  private async persistAndFormatTruncation(
    content: string,
    truncated: TruncateResult,
    toolCallId: string,
    suffix = "",
  ): Promise<string> {
    const cleanLogDir = cleanLogDirectory(this.logDir);
    const safeId = sanitizeLogId(toolCallId);
    const logFileName = `${safeId}${suffix}.log`;
    const logFilePath = path.join(cleanLogDir, logFileName);
    const normalizedLogPath = formatLogDisplayPath(cleanLogDir, logFileName);

    let logSaveError: string | undefined;
    let gitignoreWarning: string | undefined;
    try {
      await fs.mkdir(cleanLogDir, { recursive: true });
      try {
        const gitignorePath = path.join(cleanLogDir, ".gitignore");
        await fs.writeFile(gitignorePath, "*\n", { flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          gitignoreWarning = `warning: failed to create .gitignore (${error instanceof Error ? error.message : String(error)})`;
        }
      }
      await fs.writeFile(logFilePath, content, "utf-8");
    } catch (error) {
      logSaveError = error instanceof Error ? error.message : String(error);
    }

    const saveStatus = logSaveError
      ? `Failed to save full output to ${normalizedLogPath}: ${logSaveError}`
      : `Full output saved to: ${normalizedLogPath}${gitignoreWarning ? ` (${gitignoreWarning})` : ""}`;

    const limitDescription = `${formatByteLimit(this.maxBytes)} or ${this.maxLines} lines`;
    const notice = `\n\n[Output truncated: exceeded size limit (${limitDescription}). Original size: ${truncated.totalLines} lines, ${truncated.totalBytes} bytes (${(truncated.totalBytes / 1024).toFixed(1)}KB). ${saveStatus}]`;

    return truncated.preview + notice;
  }

  private async guardText(
    content: string,
    toolCallId: string,
    suffix: string,
  ): Promise<string> {
    if (content.length === 0) {
      return content;
    }
    const truncated = truncateToLimits(content, this.maxBytes, this.maxLines);
    if (!truncated.truncated) {
      return content;
    }
    return this.persistAndFormatTruncation(
      content,
      truncated,
      toolCallId,
      suffix,
    );
  }

  public async applySizeGuard(
    content: string,
    toolCallId: string,
    _toolName?: string,
  ): Promise<string> {
    if (typeof content !== "string" || content.length === 0) {
      return content;
    }

    const initial = truncateToLimits(content, this.maxBytes, this.maxLines);

    // Small results or results at boundary stay byte-identical
    if (!initial.truncated) {
      return content;
    }

    const parsed = tryParseStructuredJson(content);
    if (parsed !== null) {
      if (isBashEnvelope(parsed)) {
        const guardedStdout = await this.guardText(
          parsed.stdout,
          toolCallId,
          "-stdout",
        );
        const guardedStderr = await this.guardText(
          parsed.stderr,
          toolCallId,
          "-stderr",
        );
        if (
          guardedStdout === parsed.stdout &&
          guardedStderr === parsed.stderr
        ) {
          return content;
        }
        return JSON.stringify({
          ...parsed,
          stdout: guardedStdout,
          stderr: guardedStderr,
        });
      }

      // Structured/JSON tool results must never be truncated in a way that breaks their schema
      return content;
    }

    return this.persistAndFormatTruncation(content, initial, toolCallId);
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
      const errorMessage = `Error executing tool: ${error instanceof Error ? error.message : String(error)}`;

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
