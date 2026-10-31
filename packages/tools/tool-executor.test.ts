import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import {
  ToolExecutor,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  isStructuredJson,
} from "./tool-executor";
import { ToolRegistry } from "./registry";
import type { Tool, ToolResult } from "./tool";
import type { PermissionManager } from "@odin/runtime";
import type { ToolCall } from "@odin/shared";

class MockCommandTool implements Tool<{ output: string }> {
  constructor(
    public readonly name: string = "mock_command",
    public readonly executionMode: "parallel" | "serial" = "serial",
  ) {}

  readonly description = "Mock command tool returning controlled output";
  readonly schema = {
    type: "object" as const,
    properties: {
      output: { type: "string" },
    },
  };

  async execute(input: { output: string }): Promise<ToolResult> {
    return { content: input.output };
  }
}

const mockAllowPermissions: PermissionManager = {
  request: async () => "allow-always",
};

describe("ToolExecutor Output Size Guard", () => {
  const testTmpDir = path.join(".odin", "tmp");

  const cleanTestLogs = async () => {
    try {
      const files = await fs.readdir(testTmpDir);
      for (const file of files) {
        if (file.startsWith("test_")) {
          await fs.unlink(path.join(testTmpDir, file)).catch(() => {});
        }
      }
    } catch {
      // Directory may not exist yet
    }
  };

  beforeEach(async () => {
    await cleanTestLogs();
  });

  afterEach(async () => {
    await cleanTestLogs();
  });

  describe("Under the limit untouched", () => {
    it("leaves small free-text output byte-identical and does not write log file", async () => {
      const executor = new ToolExecutor();
      const registry = new ToolRegistry();
      const tool = new MockCommandTool("echo_cmd");
      registry.register(tool);

      const smallOutput =
        "Hello world\nThis is a short command output.\nLine 3.";
      const call: ToolCall = {
        id: "test_call_small",
        name: "echo_cmd",
        input: { output: smallOutput },
      };

      const [result] = await executor.execute([call], {
        registry,
        permissions: mockAllowPermissions,
      });

      expect(result).toBeDefined();
      expect(result!.content).toBe(smallOutput);

      const logPath = path.join(testTmpDir, "test_call_small.log");
      const exists = await fs
        .access(logPath)
        .then(() => true)
        .catch(() => false);
      expect(exists).toBe(false);
    });
  });

  describe("Over the limit truncated with log file written", () => {
    it("truncates output exceeding 1000 lines, writes full log, and formats notice correctly", async () => {
      const executor = new ToolExecutor();
      const registry = new ToolRegistry();
      const tool = new MockCommandTool("long_output_cmd");
      registry.register(tool);

      const totalLines = 1200;
      const lines = Array.from(
        { length: totalLines },
        (_, i) => `line ${i + 1}`,
      );
      const fullOutput = lines.join("\n");
      const callId = "test_call_lines_1200";

      const call: ToolCall = {
        id: callId,
        name: "long_output_cmd",
        input: { output: fullOutput },
      };

      const [result] = await executor.execute([call], {
        registry,
        permissions: mockAllowPermissions,
      });

      expect(result).toBeDefined();

      // Check log file
      const logPath = path.join(testTmpDir, `${callId}.log`);
      const logExists = await fs
        .access(logPath)
        .then(() => true)
        .catch(() => false);
      expect(logExists).toBe(true);

      const savedLog = await fs.readFile(logPath, "utf-8");
      expect(savedLog).toBe(fullOutput);

      // Check truncation notice content
      expect(result!.content).toContain(
        "[Output truncated: exceeded size limit",
      );
      expect(result!.content).toContain(`.odin/tmp/${callId}.log`);
      expect(result!.content).toContain("1200 lines");
      expect(result!.content).toContain(
        String(Buffer.byteLength(fullOutput, "utf-8")),
      );

      // Check preview is bounded to 1000 lines
      const [previewPart] = result!.content.split("\n\n[Output truncated:");
      const previewLines = previewPart!.split("\n");
      expect(previewLines.length).toBe(1000);
      expect(previewLines[0]).toBe("line 1");
      expect(previewLines[999]).toBe("line 1000");
    });

    it("truncates output exceeding 50KB, writes full log, and bounds preview to 50KB", async () => {
      const executor = new ToolExecutor();
      const registry = new ToolRegistry();
      const tool = new MockCommandTool("huge_bytes_cmd");
      registry.register(tool);

      // 60KB on 50 lines (each line ~1200 chars)
      const lineText = "X".repeat(1200);
      const lines = Array.from({ length: 50 }, () => lineText);
      const fullOutput = lines.join("\n");
      const fullBytes = Buffer.byteLength(fullOutput, "utf-8");
      expect(fullBytes).toBeGreaterThan(50 * 1024);

      const callId = "test_call_bytes_60k";
      const call: ToolCall = {
        id: callId,
        name: "huge_bytes_cmd",
        input: { output: fullOutput },
      };

      const [result] = await executor.execute([call], {
        registry,
        permissions: mockAllowPermissions,
      });

      expect(result).toBeDefined();

      // Check log file written
      const logPath = path.join(testTmpDir, `${callId}.log`);
      const savedLog = await fs.readFile(logPath, "utf-8");
      expect(savedLog).toBe(fullOutput);

      // Check notice contains full log path and original size
      expect(result!.content).toContain(
        "[Output truncated: exceeded size limit",
      );
      expect(result!.content).toContain(`.odin/tmp/${callId}.log`);
      expect(result!.content).toContain("50 lines");
      expect(result!.content).toContain(String(fullBytes));

      // Check preview is bounded by 50KB
      const [previewPart] = result!.content.split("\n\n[Output truncated:");
      expect(Buffer.byteLength(previewPart!, "utf-8")).toBeLessThanOrEqual(
        50 * 1024,
      );
    });
  });

  describe("Boundary values", () => {
    it("leaves output with exactly 1000 lines untouched (byte-identical)", async () => {
      const executor = new ToolExecutor();
      const lines = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`);
      const content = lines.join("\n");
      expect(Buffer.byteLength(content, "utf-8")).toBeLessThanOrEqual(
        DEFAULT_MAX_BYTES,
      );

      const result = await executor.applySizeGuard(
        content,
        "test_call_boundary_1000",
      );
      expect(result).toBe(content);

      const logPath = path.join(testTmpDir, "test_call_boundary_1000.log");
      const exists = await fs
        .access(logPath)
        .then(() => true)
        .catch(() => false);
      expect(exists).toBe(false);
    });

    it("truncates output with 1001 lines and writes log file", async () => {
      const executor = new ToolExecutor();
      const lines = Array.from({ length: 1001 }, (_, i) => `line ${i + 1}`);
      const content = lines.join("\n");

      const result = await executor.applySizeGuard(
        content,
        "test_call_boundary_1001",
      );
      expect(result).not.toBe(content);
      expect(result).toContain("[Output truncated:");
      expect(result).toContain("1001 lines");

      const logPath = path.join(testTmpDir, "test_call_boundary_1001.log");
      const exists = await fs
        .access(logPath)
        .then(() => true)
        .catch(() => false);
      expect(exists).toBe(true);
    });

    it("leaves output with exactly 50KB (51200 bytes) untouched (byte-identical)", async () => {
      const executor = new ToolExecutor();
      // Single line of exactly 51200 bytes
      const content = "a".repeat(DEFAULT_MAX_BYTES);
      expect(Buffer.byteLength(content, "utf-8")).toBe(51200);

      const result = await executor.applySizeGuard(
        content,
        "test_call_boundary_50kb",
      );
      expect(result).toBe(content);

      const logPath = path.join(testTmpDir, "test_call_boundary_50kb.log");
      const exists = await fs
        .access(logPath)
        .then(() => true)
        .catch(() => false);
      expect(exists).toBe(false);
    });

    it("truncates output with 50KB + 1 byte (51201 bytes) and writes log file", async () => {
      const executor = new ToolExecutor();
      const content = "a".repeat(DEFAULT_MAX_BYTES + 1);
      expect(Buffer.byteLength(content, "utf-8")).toBe(51201);

      const result = await executor.applySizeGuard(
        content,
        "test_call_boundary_50kb_plus_1",
      );
      expect(result).not.toBe(content);
      expect(result).toContain("[Output truncated:");
      expect(result).toContain("51201 bytes");

      const logPath = path.join(
        testTmpDir,
        "test_call_boundary_50kb_plus_1.log",
      );
      const exists = await fs
        .access(logPath)
        .then(() => true)
        .catch(() => false);
      expect(exists).toBe(true);
    });
  });

  describe("Structured/JSON tool results schema preservation", () => {
    it("never truncates structured JSON objects even if exceeding 1000 lines or 50KB", async () => {
      const executor = new ToolExecutor();
      const largeObject: Record<string, string> = {};
      for (let i = 0; i < 1500; i++) {
        largeObject[`key_${i}`] = `value_${i}_data`;
      }
      const jsonContent = JSON.stringify(largeObject, null, 2);
      expect(jsonContent.split("\n").length).toBeGreaterThan(DEFAULT_MAX_LINES);
      expect(isStructuredJson(jsonContent)).toBe(true);

      const result = await executor.applySizeGuard(
        jsonContent,
        "test_call_json_obj",
      );
      expect(result).toBe(jsonContent); // Byte-identical

      // Ensure JSON remains perfectly parseable
      const parsed = JSON.parse(result);
      expect(parsed).toEqual(largeObject);

      // No log written
      const logPath = path.join(testTmpDir, "test_call_json_obj.log");
      const exists = await fs
        .access(logPath)
        .then(() => true)
        .catch(() => false);
      expect(exists).toBe(false);
    });

    it("never truncates structured JSON arrays even if exceeding 50KB", async () => {
      const executor = new ToolExecutor();
      const largeArray = Array.from({ length: 2000 }, (_, i) => ({
        id: i,
        message: "sample log entry for testing json preservation",
      }));
      const jsonContent = JSON.stringify(largeArray, null, 2);
      expect(Buffer.byteLength(jsonContent, "utf-8")).toBeGreaterThan(
        DEFAULT_MAX_BYTES,
      );
      expect(isStructuredJson(jsonContent)).toBe(true);

      const result = await executor.applySizeGuard(
        jsonContent,
        "test_call_json_arr",
      );
      expect(result).toBe(jsonContent);

      const parsed = JSON.parse(result);
      expect(parsed).toEqual(largeArray);
    });
  });

  describe("Parallel and serial execution via ToolExecutor.execute", () => {
    it("guards both parallel and serial tool executions simultaneously", async () => {
      const executor = new ToolExecutor();
      const registry = new ToolRegistry();

      const parallelTool = new MockCommandTool("parallel_cmd", "parallel");
      const serialTool = new MockCommandTool("serial_cmd", "serial");
      registry.register(parallelTool);
      registry.register(serialTool);

      const hugeOutput1 = Array.from(
        { length: 1100 },
        (_, i) => `p_line ${i}`,
      ).join("\n");
      const hugeOutput2 = Array.from(
        { length: 1200 },
        (_, i) => `s_line ${i}`,
      ).join("\n");

      const calls: ToolCall[] = [
        {
          id: "test_call_par",
          name: "parallel_cmd",
          input: { output: hugeOutput1 },
        },
        {
          id: "test_call_ser",
          name: "serial_cmd",
          input: { output: hugeOutput2 },
        },
      ];

      const results = await executor.execute(calls, {
        registry,
        permissions: mockAllowPermissions,
      });

      expect(results.length).toBe(2);
      expect(results[0]!.toolCallId).toBe("test_call_par");
      expect(results[0]!.content).toContain("[Output truncated:");
      expect(results[0]!.content).toContain(".odin/tmp/test_call_par.log");

      expect(results[1]!.toolCallId).toBe("test_call_ser");
      expect(results[1]!.content).toContain("[Output truncated:");
      expect(results[1]!.content).toContain(".odin/tmp/test_call_ser.log");

      const logPar = await fs.readFile(
        path.join(testTmpDir, "test_call_par.log"),
        "utf-8",
      );
      expect(logPar).toBe(hugeOutput1);

      const logSer = await fs.readFile(
        path.join(testTmpDir, "test_call_ser.log"),
        "utf-8",
      );
      expect(logSer).toBe(hugeOutput2);
    });
  });
});
