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

export function isStructuredJson(content: string): boolean {
  const trimmed = content.trim();
  if (
    (!trimmed.startsWith("{") || !trimmed.endsWith("}")) &&
    (!trimmed.startsWith("[") || !trimmed.endsWith("]"))
  ) {
    return false;
  }
  try {
    const parsed = JSON.parse(trimmed);
    return typeof parsed === "object" && parsed !== null;
  } catch {
    return false;
  }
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

  public async applySizeGuard(
    content: string,
    toolCallId: string,
  ): Promise<string> {
    if (typeof content !== "string" || content.length === 0) {
      return content;
    }

    const lines = content.split("\n");
    const totalLines = lines.length;
    const totalBytes = Buffer.byteLength(content, "utf-8");

    const exceedsLines = totalLines > this.maxLines;
    const exceedsBytes = totalBytes > this.maxBytes;

    // Small results or results at boundary stay byte-identical
    if (!exceedsLines && !exceedsBytes) {
      return content;
    }

    // Structured/JSON tool results must never be truncated in a way that breaks their schema
    if (isStructuredJson(content)) {
      return content;
    }

    // Ensure directory exists and keep out of version control
    const cleanLogDir = this.logDir.replace(/[/\\]+$/, "");
    await fs.mkdir(cleanLogDir, { recursive: true });
    try {
      const gitignorePath = path.join(cleanLogDir, ".gitignore");
      await fs.writeFile(gitignorePath, "*\n", { flag: "wx" });
    } catch {
      // Already exists or ignore
    }

    const safeId = (toolCallId || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_");
    const logFileName = `${safeId}.log`;
    const logFilePath = path.join(cleanLogDir, logFileName);

    // Write complete original output to log file
    await fs.writeFile(logFilePath, content, "utf-8");

    const normalizedLogPath = `${cleanLogDir.replace(/\\/g, "/")}/${logFileName}`;

    // Create bounded preview (bounded by maxLines and maxBytes)
    let preview = lines.slice(0, this.maxLines).join("\n");
    if (Buffer.byteLength(preview, "utf-8") > this.maxBytes) {
      const buf = Buffer.from(preview, "utf-8").subarray(0, this.maxBytes);
      preview = buf.toString("utf-8");
    }

    const notice = `\n\n[Output truncated: exceeded size limit (roughly 50KB or 1000 lines). Original size: ${totalLines} lines, ${totalBytes} bytes (${(totalBytes / 1024).toFixed(1)}KB). Full output saved to: ${normalizedLogPath}]`;

    return preview + notice;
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

      const content = await this.applySizeGuard(result.content, call.id);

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
