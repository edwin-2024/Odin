import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  ToolExecutor,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  isStructuredJson,
  sanitizeLogId,
} from "./tool-executor";
import { BashTool } from "./bash-tool";
import { GitDiffTool } from "./git-diff";
import { ToolRegistry } from "./registry";
import type { Tool, ToolResult } from "./tool";
import type { Git, PermissionManager, Terminal } from "@odin/runtime";
import { TerminalStream } from "@odin/runtime/terminal/terminal-stream";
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

function createMockTerminal(
  stdout: string,
  stderr: string,
  exitCode: number,
): Terminal {
  return {
    run(): TerminalStream {
      const stream = new TerminalStream();
      if (stdout.length > 0) {
        stream.push({ type: "stdout", data: stdout });
      }
      if (stderr.length > 0) {
        stream.push({ type: "stderr", data: stderr });
      }
      stream.push({ type: "exit", code: exitCode });
      stream.close();
      return stream;
    },
  };
}

const mockAllowPermissions: PermissionManager = {
  request: async () => "allow-always",
};

describe("ToolExecutor Output Size Guard", () => {
  let testTmpDir: string;
  let normalizedTmpDir: string;

  beforeEach(async () => {
    testTmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "odin-tool-executor-test-"),
    );
    normalizedTmpDir = testTmpDir.replace(/\\/g, "/");
  });

  afterEach(async () => {
    await fs.rm(testTmpDir, { recursive: true, force: true });
  });

  const createExecutor = (options = {}) =>
    new ToolExecutor({ logDir: testTmpDir, ...options });

  describe("Under the limit untouched", () => {
    it("leaves small free-text output byte-identical and does not write log file", async () => {
      const executor = createExecutor();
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
    it("truncates output exceeding 1000 lines, writes full log and .gitignore, and formats notice accurately", async () => {
      const executor = createExecutor();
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

      // Check log file and .gitignore
      const logPath = path.join(testTmpDir, `${callId}.log`);
      const savedLog = await fs.readFile(logPath, "utf-8");
      expect(savedLog).toBe(fullOutput);

      const gitignore = await fs.readFile(
        path.join(testTmpDir, ".gitignore"),
        "utf-8",
      );
      expect(gitignore).toBe("*\n");

      // Check truncation notice content
      expect(result!.content).toContain(
        "[Output truncated: exceeded size limit (50KB or 1000 lines).",
      );
      expect(result!.content).not.toContain("roughly");
      expect(result!.content).toContain(`${normalizedTmpDir}/${callId}.log`);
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
      const executor = createExecutor();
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
        "[Output truncated: exceeded size limit (50KB or 1000 lines).",
      );
      expect(result!.content).toContain(`${normalizedTmpDir}/${callId}.log`);
      expect(result!.content).toContain("50 lines");
      expect(result!.content).toContain(String(fullBytes));

      // Check preview is bounded by 50KB
      const [previewPart] = result!.content.split("\n\n[Output truncated:");
      expect(Buffer.byteLength(previewPart!, "utf-8")).toBeLessThanOrEqual(
        50 * 1024,
      );
    });

    it("reflects custom maxBytes and maxLines accurately in the notice", async () => {
      const kbExecutor = createExecutor({ maxBytes: 2048, maxLines: 5 });
      const kbResult = await kbExecutor.applySizeGuard(
        "1\n2\n3\n4\n5\n6\n7",
        "custom_kb",
      );
      expect(kbResult).toContain(
        "[Output truncated: exceeded size limit (2KB or 5 lines).",
      );
      expect(kbResult).not.toContain("50KB");
      expect(kbResult).not.toContain("1000 lines");
      expect(kbResult).not.toContain("roughly");

      const byteExecutor = createExecutor({ maxBytes: 100, maxLines: 10 });
      const byteResult = await byteExecutor.applySizeGuard(
        "x".repeat(150),
        "custom_bytes",
      );
      expect(byteResult).toContain(
        "[Output truncated: exceeded size limit (100 bytes or 10 lines).",
      );
    });
  });

  describe("UTF-8 multi-byte boundary slicing", () => {
    it("cuts emoji (4-byte) sequences cleanly on code-point boundaries without U+FFFD", async () => {
      const executor = createExecutor({ maxBytes: 10, maxLines: 100 });
      // "ab" (2 bytes) + 😀 (4 bytes) + 😀 (4 bytes) + 😀 (4 bytes) = 14 bytes
      const content = "ab😀😀😀";
      const result = await executor.applySizeGuard(content, "utf8_emoji_exact");
      const [preview] = result.split("\n\n[Output truncated:");
      expect(preview).toBe("ab😀😀");
      expect(preview).not.toContain("\uFFFD");
      expect(Buffer.byteLength(preview!, "utf-8")).toBe(10);

      // maxBytes = 9 cuts inside the 2nd emoji; must back up to 6 bytes ("ab😀")
      const splitExecutor = createExecutor({ maxBytes: 9, maxLines: 100 });
      const splitResult = await splitExecutor.applySizeGuard(
        content,
        "utf8_emoji_split",
      );
      const [splitPreview] = splitResult.split("\n\n[Output truncated:");
      expect(splitPreview).toBe("ab😀");
      expect(splitPreview).not.toContain("\uFFFD");
      expect(Buffer.byteLength(splitPreview!, "utf-8")).toBeLessThanOrEqual(9);

      const savedLog = await fs.readFile(
        path.join(testTmpDir, "utf8_emoji_split.log"),
        "utf-8",
      );
      expect(savedLog).toBe(content);
    });

    it("cuts CJK (3-byte) sequences cleanly on code-point boundaries without U+FFFD", async () => {
      const executor = createExecutor({ maxBytes: 8, maxLines: 100 });
      // "a" (1) + 中 (3) + 文 (3) + 字 (3) = 10 bytes; 8 lands inside 字 (bytes 7..9)
      const content = "a中文字";
      const result = await executor.applySizeGuard(content, "utf8_cjk_split");
      const [preview] = result.split("\n\n[Output truncated:");
      expect(preview).toBe("a中文");
      expect(preview).not.toContain("\uFFFD");
      expect(Buffer.byteLength(preview!, "utf-8")).toBe(7);
      expect(Buffer.byteLength(preview!, "utf-8")).toBeLessThanOrEqual(8);
    });
  });

  describe("Boundary values", () => {
    it("leaves output with exactly 1000 lines untouched (byte-identical)", async () => {
      const executor = createExecutor();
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
      const executor = createExecutor();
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
      const executor = createExecutor();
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
      const executor = createExecutor();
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

  describe("BashTool JSON envelope guarding", () => {
    it("truncates runaway stdout and stderr fields while keeping valid JSON and exitCode intact", async () => {
      const hugeStdout = Array.from(
        { length: 1200 },
        (_, i) => `out ${i + 1}`,
      ).join("\n");
      const hugeStderr = "E".repeat(DEFAULT_MAX_BYTES + 5000);
      const bashTool = new BashTool(
        createMockTerminal(hugeStdout, hugeStderr, 2),
      );
      const registry = new ToolRegistry();
      registry.register(bashTool);
      const executor = createExecutor();

      const [result] = await executor.execute(
        [{ id: "bash_runaway", name: "bash", input: { command: "noisy" } }],
        { registry, permissions: mockAllowPermissions },
      );

      const parsed = JSON.parse(result!.content) as {
        stdout: string;
        stderr: string;
        exitCode: number;
      };
      expect(parsed.exitCode).toBe(2);
      expect(parsed.stdout).toContain("[Output truncated:");
      expect(parsed.stdout).toContain(
        `${normalizedTmpDir}/bash_runaway-stdout.log`,
      );
      expect(parsed.stderr).toContain("[Output truncated:");
      expect(parsed.stderr).toContain(
        `${normalizedTmpDir}/bash_runaway-stderr.log`,
      );

      expect(Buffer.byteLength(result!.content, "utf-8")).toBeLessThanOrEqual(
        DEFAULT_MAX_BYTES,
      );
      const [stdoutPreview] = parsed.stdout.split("\n\n[Output truncated:");
      const [stderrPreview] = parsed.stderr.split("\n\n[Output truncated:");
      expect(stdoutPreview!.split("\n").length).toBeLessThanOrEqual(
        DEFAULT_MAX_LINES,
      );
      expect(
        stdoutPreview!.split("\n").length + stderrPreview!.split("\n").length,
      ).toBeLessThanOrEqual(DEFAULT_MAX_LINES);
      expect(Buffer.byteLength(stderrPreview!, "utf-8")).toBeLessThanOrEqual(
        DEFAULT_MAX_BYTES,
      );

      expect(
        await fs.readFile(
          path.join(testTmpDir, "bash_runaway-stdout.log"),
          "utf-8",
        ),
      ).toBe(hugeStdout);
      expect(
        await fs.readFile(
          path.join(testTmpDir, "bash_runaway-stderr.log"),
          "utf-8",
        ),
      ).toBe(hugeStderr);
    });

    it("truncates bash stdout even when stdout itself is valid JSON, leaving small stderr untouched", async () => {
      const hugeJsonStdout = JSON.stringify(
        Array.from({ length: 1500 }, (_, i) => ({ index: i, val: "payload" })),
        null,
        2,
      );
      const bashTool = new BashTool(
        createMockTerminal(hugeJsonStdout, "minor warning\n", 0),
      );
      const registry = new ToolRegistry();
      registry.register(bashTool);
      const executor = createExecutor();

      const [result] = await executor.execute(
        [{ id: "bash_json_out", name: "bash", input: { command: "cat big.json" } }],
        { registry, permissions: mockAllowPermissions },
      );

      const parsed = JSON.parse(result!.content) as {
        stdout: string;
        stderr: string;
        exitCode: number;
      };
      expect(parsed.exitCode).toBe(0);
      expect(parsed.stdout).toContain("[Output truncated:");
      expect(parsed.stderr).toBe("minor warning\n");

      const stderrLogExists = await fs
        .access(path.join(testTmpDir, "bash_json_out-stderr.log"))
        .then(() => true)
        .catch(() => false);
      expect(stderrLogExists).toBe(false);
      expect(
        await fs.readFile(
          path.join(testTmpDir, "bash_json_out-stdout.log"),
          "utf-8",
        ),
      ).toBe(hugeJsonStdout);
    });

    it("caps combined 45KB stdout + 45KB stderr envelope to <= 50KB and preserves full raw logs", async () => {
      const stdout = "O".repeat(45 * 1024);
      const stderr = "E".repeat(45 * 1024);
      const bashTool = new BashTool(createMockTerminal(stdout, stderr, 1));
      const registry = new ToolRegistry();
      registry.register(bashTool);
      const executor = createExecutor();

      const [result] = await executor.execute(
        [{ id: "bash_combined_90k", name: "bash", input: { command: "both" } }],
        { registry, permissions: mockAllowPermissions },
      );

      expect(Buffer.byteLength(result!.content, "utf-8")).toBeLessThanOrEqual(
        DEFAULT_MAX_BYTES,
      );

      const parsed = JSON.parse(result!.content) as {
        stdout: string;
        stderr: string;
        exitCode: number;
      };
      expect(parsed.exitCode).toBe(1);
      expect(parsed.stdout).toContain("[Output truncated:");
      expect(parsed.stderr).toContain("[Output truncated:");
      expect(
        await fs.readFile(
          path.join(testTmpDir, "bash_combined_90k-stdout.log"),
          "utf-8",
        ),
      ).toBe(stdout);
      expect(
        await fs.readFile(
          path.join(testTmpDir, "bash_combined_90k-stderr.log"),
          "utf-8",
        ),
      ).toBe(stderr);
    });

    it("caps 35KB JSON-escaped quote and control-char stdout envelopes to <= 50KB and preserves original raw stdout", async () => {
      const quoteStdout = '"'.repeat(35 * 1024);
      const controlStdout = "\u0001".repeat(35 * 1024);
      const executor = createExecutor();

      for (const [id, rawStdout] of [
        ["bash_escaped_quotes", quoteStdout],
        ["bash_escaped_control", controlStdout],
      ] as const) {
        const bashTool = new BashTool(createMockTerminal(rawStdout, "", 0));
        const registry = new ToolRegistry();
        registry.register(bashTool);

        const [result] = await executor.execute(
          [{ id, name: "bash", input: { command: "escape" } }],
          { registry, permissions: mockAllowPermissions },
        );

        expect(Buffer.byteLength(result!.content, "utf-8")).toBeLessThanOrEqual(
          DEFAULT_MAX_BYTES,
        );
        const parsed = JSON.parse(result!.content) as {
          stdout: string;
          stderr: string;
          exitCode: number;
        };
        expect(parsed.exitCode).toBe(0);
        expect(parsed.stderr).toBe("");
        expect(parsed.stdout).toContain("[Output truncated:");
        expect(parsed.stdout).toContain(`${normalizedTmpDir}/${id}-stdout.log`);
        expect(
          await fs.readFile(path.join(testTmpDir, `${id}-stdout.log`), "utf-8"),
        ).toBe(rawStdout);
      }
    });

    it("truncates bash stdout exceeding 1000 lines even when serialized JSON is under 50KB", async () => {
      const stdout = Array.from({ length: 1500 }, (_, i) => `l${i + 1}`).join(
        "\n",
      );
      const serialized = JSON.stringify({ stdout, stderr: "", exitCode: 0 });
      expect(Buffer.byteLength(serialized, "utf-8")).toBeLessThan(
        DEFAULT_MAX_BYTES,
      );

      const bashTool = new BashTool(createMockTerminal(stdout, "", 0));
      const registry = new ToolRegistry();
      registry.register(bashTool);
      const executor = createExecutor();

      const [result] = await executor.execute(
        [{ id: "bash_1500_lines", name: "bash", input: { command: "seq" } }],
        { registry, permissions: mockAllowPermissions },
      );

      const parsed = JSON.parse(result!.content) as {
        stdout: string;
        stderr: string;
        exitCode: number;
      };
      expect(parsed.exitCode).toBe(0);
      expect(parsed.stderr).toBe("");
      expect(parsed.stdout).toContain("[Output truncated:");
      expect(parsed.stdout).toContain("1500 lines");
      const [preview] = parsed.stdout.split("\n\n[Output truncated:");
      expect(preview!.split("\n").length).toBe(DEFAULT_MAX_LINES);
      expect(
        await fs.readFile(
          path.join(testTmpDir, "bash_1500_lines-stdout.log"),
          "utf-8",
        ),
      ).toBe(stdout);
    });

    it("truncates bash stdout under custom maxLines: 5 with 20 short lines", async () => {
      const stdout = Array.from({ length: 20 }, (_, i) => `s${i + 1}`).join(
        "\n",
      );
      const bashTool = new BashTool(createMockTerminal(stdout, "", 0));
      const registry = new ToolRegistry();
      registry.register(bashTool);
      const executor = createExecutor({ maxLines: 5 });

      const [result] = await executor.execute(
        [{ id: "bash_custom_lines", name: "bash", input: { command: "seq" } }],
        { registry, permissions: mockAllowPermissions },
      );

      const parsed = JSON.parse(result!.content) as {
        stdout: string;
        stderr: string;
        exitCode: number;
      };
      expect(parsed.stdout).toContain(
        "[Output truncated: exceeded size limit (50KB or 5 lines).",
      );
      const [preview] = parsed.stdout.split("\n\n[Output truncated:");
      expect(preview!.split("\n")).toEqual(["s1", "s2", "s3", "s4", "s5"]);
      expect(
        await fs.readFile(
          path.join(testTmpDir, "bash_custom_lines-stdout.log"),
          "utf-8",
        ),
      ).toBe(stdout);
    });

    it("compacts pretty-printed bash envelopes exceeding maxLines when stdout and stderr fit", async () => {
      const prettyEnvelope = JSON.stringify(
        { stdout: "ok", stderr: "", exitCode: 0 },
        null,
        2,
      );
      const tool = new MockCommandTool("bash");
      const registry = new ToolRegistry();
      registry.register(tool);
      const executor = createExecutor({ maxLines: 2 });

      const [result] = await executor.execute(
        [{ id: "bash_pretty", name: "bash", input: { output: prettyEnvelope } }],
        { registry, permissions: mockAllowPermissions },
      );

      expect(result!.content.split("\n").length).toBe(1);
      expect(JSON.parse(result!.content)).toEqual({
        stdout: "ok",
        stderr: "",
        exitCode: 0,
      });
    });

    it("does not truncate stdout of non-bash tools returning extra keys alongside stdout/stderr/exitCode", async () => {
      const payload = JSON.stringify({
        stdout: "ok",
        stderr: "",
        exitCode: 0,
        records: Array.from({ length: 1500 }, (_, i) => ({
          id: i,
          msg: "structured record payload data",
        })),
      });
      expect(Buffer.byteLength(payload, "utf-8")).toBeGreaterThan(
        DEFAULT_MAX_BYTES,
      );

      const tool = new MockCommandTool("custom_report");
      const registry = new ToolRegistry();
      registry.register(tool);
      const executor = createExecutor();

      const [result] = await executor.execute(
        [{ id: "non_bash_env", name: "custom_report", input: { output: payload } }],
        { registry, permissions: mockAllowPermissions },
      );

      expect(result!.content).toBe(payload);
      const logExists = await fs
        .access(path.join(testTmpDir, "non_bash_env-stdout.log"))
        .then(() => true)
        .catch(() => false);
      expect(logExists).toBe(false);
    });

    it("does not falsely treat non-bash exact-3-key JSON as a bash envelope", async () => {
      const payload = JSON.stringify({
        stdout: "x".repeat(DEFAULT_MAX_BYTES + 1000),
        stderr: "",
        exitCode: 0,
      });
      const tool = new MockCommandTool("inspect_envelope");
      const registry = new ToolRegistry();
      registry.register(tool);
      const executor = createExecutor();

      const [result] = await executor.execute(
        [{ id: "non_bash_exact3", name: "inspect_envelope", input: { output: payload } }],
        { registry, permissions: mockAllowPermissions },
      );

      expect(result!.content).toBe(payload);
    });

    it("does not truncate bash stdout when envelope has extra keys", async () => {
      const payload = JSON.stringify({
        stdout: "x".repeat(DEFAULT_MAX_BYTES + 1000),
        stderr: "",
        exitCode: 0,
        extra: true,
      });
      const tool = new MockCommandTool("bash");
      const registry = new ToolRegistry();
      registry.register(tool);
      const executor = createExecutor();

      const [result] = await executor.execute(
        [{ id: "bash_extra_key", name: "bash", input: { output: payload } }],
        { registry, permissions: mockAllowPermissions },
      );

      expect(result!.content).toBe(payload);
    });
  });

  describe("Option validation and zero-limit edge cases", () => {
    it("rejects NaN, Infinity, negative, and fractional maxBytes/maxLines options", () => {
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 10.5, 1.1 * 1024]) {
        expect(() => createExecutor({ maxBytes: bad })).toThrow(RangeError);
        expect(() => createExecutor({ maxLines: bad })).toThrow(RangeError);
      }
    });

    it("handles empty string with maxBytes: 0 and maxLines: 0 cleanly", async () => {
      const executor = createExecutor({ maxBytes: 0, maxLines: 0 });
      expect(await executor.applySizeGuard("", "zero_empty")).toBe("");

      const bashTool = new BashTool(createMockTerminal("", "", 0));
      const registry = new ToolRegistry();
      registry.register(bashTool);
      const [result] = await executor.execute(
        [{ id: "bash_zero_empty", name: "bash", input: { command: "true" } }],
        { registry, permissions: mockAllowPermissions },
      );
      expect(JSON.parse(result!.content)).toEqual({
        stdout: "",
        stderr: "",
        exitCode: 0,
      });
      const stdoutLogExists = await fs
        .access(path.join(testTmpDir, "bash_zero_empty-stdout.log"))
        .then(() => true)
        .catch(() => false);
      expect(stdoutLogExists).toBe(false);
    });

    it("truncates non-empty content to empty preview when maxBytes: 0 or maxLines: 0", async () => {
      const zeroBytes = createExecutor({ maxBytes: 0, maxLines: 10 });
      const byteRes = await zeroBytes.applySizeGuard("hello", "zero_bytes");
      expect(byteRes.startsWith("\n\n[Output truncated:")).toBe(true);

      const zeroLines = createExecutor({ maxBytes: 100, maxLines: 0 });
      const lineRes = await zeroLines.applySizeGuard("hello", "zero_lines");
      expect(lineRes.startsWith("\n\n[Output truncated:")).toBe(true);
    });
  });

  describe("Multi-MB single-line truncation", () => {
    it("truncates 2MB single-line output cleanly to <= 50KB preview and saves full log", async () => {
      const executor = createExecutor();
      const twoMb = "a".repeat(2 * 1024 * 1024);
      const result = await executor.applySizeGuard(twoMb, "multi_mb_single");

      const [preview] = result.split("\n\n[Output truncated:");
      expect(Buffer.byteLength(preview!, "utf-8")).toBe(DEFAULT_MAX_BYTES);
      expect(result).toContain("[Output truncated:");
      expect(result).toContain(String(2 * 1024 * 1024));
      expect(
        await fs.readFile(
          path.join(testTmpDir, "multi_mb_single.log"),
          "utf-8",
        ),
      ).toBe(twoMb);
    });
  });

  describe("GitDiffTool single-layer truncation through ToolExecutor", () => {
    it("truncates runaway git_diff once and saves the complete diff in the log file", async () => {
      const fullDiff = Array.from(
        { length: 1200 },
        (_, i) => `+diff line ${i + 1}`,
      ).join("\n");
      const mockGit: Git = {
        status: async () => ({
          branch: "main",
          staged: [],
          modified: [],
          untracked: [],
        }),
        diff: async () => fullDiff,
        log: async () => [],
        commit: async () => {},
      };

      const registry = new ToolRegistry();
      registry.register(new GitDiffTool(mockGit));
      const executor = createExecutor();

      const [result] = await executor.execute(
        [{ id: "git_diff_once", name: "git_diff", input: {} }],
        { registry, permissions: mockAllowPermissions },
      );

      expect(result!.content).toContain("[Output truncated:");
      expect(result!.content).not.toContain("[Diff truncated:");
      const savedLog = await fs.readFile(
        path.join(testTmpDir, "git_diff_once.log"),
        "utf-8",
      );
      expect(savedLog).toBe(fullDiff);
    });
  });

  describe("Structured/JSON tool results schema preservation", () => {
    it("never truncates structured JSON objects even if exceeding 1000 lines or 50KB", async () => {
      const executor = createExecutor();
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
      const executor = createExecutor();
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

  describe("safeId collision resistance and length bounds", () => {
    it("prevents collisions between sanitized IDs like call:1 and call/1", async () => {
      const executor = createExecutor({ maxBytes: 10, maxLines: 100 });
      const contentA = "OUTPUT_FROM_COLON_CALL";
      const contentB = "OUTPUT_FROM_SLASH_CALL";

      const idA = sanitizeLogId("call:1");
      const idB = sanitizeLogId("call/1");
      expect(idA).not.toBe(idB);
      expect(sanitizeLogId("clean_id-1.0")).toBe("clean_id-1.0");
      expect(sanitizeLogId("..")).not.toBe("..");

      await executor.applySizeGuard(contentA, "call:1");
      await executor.applySizeGuard(contentB, "call/1");

      expect(
        await fs.readFile(path.join(testTmpDir, `${idA}.log`), "utf-8"),
      ).toBe(contentA);
      expect(
        await fs.readFile(path.join(testTmpDir, `${idB}.log`), "utf-8"),
      ).toBe(contentB);
    });

    it("caps very long toolCallId (>300 chars) deterministically to avoid ENAMETOOLONG", async () => {
      const executor = createExecutor({ maxBytes: 10, maxLines: 100 });
      const longId = "a".repeat(350);
      const longIdVariant = `${"a".repeat(349)}b`;
      const content = "LONG_ID_FULL_CONTENT";

      const safeId = sanitizeLogId(longId);
      const safeIdVariant = sanitizeLogId(longIdVariant);
      expect(safeId.length).toBeLessThan(140);
      expect(safeId).not.toBe(safeIdVariant);

      const result = await executor.applySizeGuard(content, longId);
      expect(result).toContain(`${safeId}.log`);
      expect(
        await fs.readFile(path.join(testTmpDir, `${safeId}.log`), "utf-8"),
      ).toBe(content);
    });

    it("hashes Windows reserved device names with a safe prefix so logs write safely", async () => {
      const executor = createExecutor({ maxBytes: 10, maxLines: 100 });
      const reservedNames = ["NUL", "con", "COM1", "aux.foo"] as const;
      const seen = new Set<string>();

      for (const rawId of reservedNames) {
        const safeId = sanitizeLogId(rawId);
        expect(safeId).not.toBe(rawId);
        expect(safeId).toMatch(/^_.*-[0-9a-f]{8}$/);
        const baseName = safeId.split(".")[0]!;
        expect(baseName).not.toMatch(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i);
        expect(seen.has(safeId)).toBe(false);
        seen.add(safeId);

        const content = `CONTENT_FOR_${rawId}`;
        await executor.applySizeGuard(content, rawId);
        expect(
          await fs.readFile(path.join(testTmpDir, `${safeId}.log`), "utf-8"),
        ).toBe(content);
      }
    });
  });

  describe("Graceful fallback on log write failure", () => {
    it("returns bounded preview and failure notice when logDir cannot be created", async () => {
      const blockingFile = path.join(testTmpDir, "not-a-directory");
      await fs.writeFile(blockingFile, "blocker", "utf-8");

      const executor = new ToolExecutor({
        logDir: blockingFile,
        maxBytes: 20,
        maxLines: 5,
      });

      const content = "123456789012345678901234567890";
      const result = await executor.applySizeGuard(content, "write_fail_call");

      const [preview] = result.split("\n\n[Output truncated:");
      expect(preview).toBe("12345678901234567890");
      expect(result).toContain(
        "[Output truncated: exceeded size limit (20 bytes or 5 lines).",
      );
      expect(result).toContain("Failed to save full output to");
    });

    it("writes separate log files without overwriting on duplicate toolCallId", async () => {
      const executor = createExecutor({ maxBytes: 10, maxLines: 100 });
      const first = "FIRST_CALL_FULL_OUTPUT";
      const second = "SECOND_CALL_FULL_OUTPUT";

      const res1 = await executor.applySizeGuard(first, "dup_call");
      const res2 = await executor.applySizeGuard(second, "dup_call");

      expect(res1).toContain(`${normalizedTmpDir}/dup_call.log`);
      expect(res2).toContain(`${normalizedTmpDir}/dup_call-2.log`);
      expect(
        await fs.readFile(path.join(testTmpDir, "dup_call.log"), "utf-8"),
      ).toBe(first);
      expect(
        await fs.readFile(path.join(testTmpDir, "dup_call-2.log"), "utf-8"),
      ).toBe(second);
    });

    it("does not collide empty or whitespace-only toolCallId with literal 'unknown'", async () => {
      const executor = createExecutor({ maxBytes: 10, maxLines: 100 });
      const emptyId = sanitizeLogId("");
      const wsId = sanitizeLogId("   ");
      const unknownId = sanitizeLogId("unknown");

      expect(emptyId).not.toBe(unknownId);
      expect(wsId).not.toBe(unknownId);
      expect(emptyId).not.toBe(wsId);

      await executor.applySizeGuard("EMPTY_ID_PAYLOAD", "");
      await executor.applySizeGuard("WS_ID_PAYLOAD", "   ");
      await executor.applySizeGuard("UNKNOWN_ID_PAYLOAD", "unknown");

      expect(
        await fs.readFile(path.join(testTmpDir, `${emptyId}.log`), "utf-8"),
      ).toBe("EMPTY_ID_PAYLOAD");
      expect(
        await fs.readFile(path.join(testTmpDir, `${wsId}.log`), "utf-8"),
      ).toBe("WS_ID_PAYLOAD");
      expect(
        await fs.readFile(path.join(testTmpDir, `${unknownId}.log`), "utf-8"),
      ).toBe("UNKNOWN_ID_PAYLOAD");
    });

    it("truncates oversized thrown tool errors and saves full error text to disk", async () => {
      const hugeMessage = "E".repeat(DEFAULT_MAX_BYTES + 2000);
      const throwingTool: Tool<Record<string, never>> = {
        name: "exploding_tool",
        executionMode: "serial",
        description: "Always throws a huge error",
        schema: { type: "object", properties: {} },
        async execute() {
          throw new Error(hugeMessage);
        },
      };
      const registry = new ToolRegistry();
      registry.register(throwingTool);
      const executor = createExecutor();

      const [result] = await executor.execute(
        [{ id: "huge_error_call", name: "exploding_tool", input: {} }],
        { registry, permissions: mockAllowPermissions },
      );

      expect(result!.content.startsWith("Error executing tool: ")).toBe(true);
      expect(result!.content).toContain("[Output truncated:");
      const [preview] = result!.content.split("\n\n[Output truncated:");
      expect(Buffer.byteLength(preview!, "utf-8")).toBeLessThanOrEqual(
        DEFAULT_MAX_BYTES,
      );
      expect(
        await fs.readFile(
          path.join(testTmpDir, "huge_error_call.log"),
          "utf-8",
        ),
      ).toBe(`Error executing tool: ${hugeMessage}`);
    });
  });

  describe("Parallel and serial execution via ToolExecutor.execute", () => {
    it("guards both parallel and serial tool executions simultaneously", async () => {
      const executor = createExecutor();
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
      expect(results[0]!.content).toContain(
        `${normalizedTmpDir}/test_call_par.log`,
      );

      expect(results[1]!.toolCallId).toBe("test_call_ser");
      expect(results[1]!.content).toContain("[Output truncated:");
      expect(results[1]!.content).toContain(
        `${normalizedTmpDir}/test_call_ser.log`,
      );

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
