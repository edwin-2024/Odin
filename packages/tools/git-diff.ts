import type { Git } from "@odin/runtime";
import type { Tool, ToolResult } from "./tool";

export interface GitDiffInput {
  staged?: boolean;
  path?: string;
  target?: string;
}

export class GitDiffTool implements Tool<GitDiffInput> {
  readonly name = "git_diff";
  readonly executionMode = "parallel" as const;

  readonly description =
    "Inspect git diffs for working tree, staged changes, or against specific branches/commits.";

  readonly schema = {
    type: "object" as const,
    properties: {
      staged: {
        type: "boolean",
        description:
          "Whether to view staged changes compared against HEAD instead of the working tree.",
      },
      path: {
        type: "string",
        description:
          "Optional file path to limit the diff to a specific file or directory.",
      },
      target: {
        type: "string",
        description:
          "Optional commit hash, branch name, or git ref to diff against.",
      },
    },
  };

  constructor(private readonly git: Git) {}

  async execute(input?: GitDiffInput): Promise<ToolResult> {
    if (input) {
      if (input.staged !== undefined && typeof input.staged !== "boolean") {
        throw new Error("staged must be a boolean");
      }
      if (
        input.path !== undefined &&
        (typeof input.path !== "string" || input.path.trim().length === 0)
      ) {
        throw new Error("path must be a non-empty string");
      }
      if (
        input.target !== undefined &&
        (typeof input.target !== "string" || input.target.trim().length === 0)
      ) {
        throw new Error("target must be a non-empty string");
      }
    }

    const diff = await this.git.diff(input);

    return {
      content: diff,
    };
  }
}
