import { describe, expect, it } from "vitest";
import {
  decideSetupFailedWorkspaceRecheck,
  parseInheritedWorkspaceReuseUnavailable,
} from "./service.js";

// NFM-6224 D3b: the non-retryable re-block must re-validate the failing
// precondition before blocking on a stale terminal. The only proven-repairable
// shape in scope is setup_failed + inherited-workspace-reuse-unavailable
// (verbatim message from the NFM-6222 verdict, run 4e6be0d6 @ 06:15Z).
const VERDICT_MESSAGE =
  "Issue NFM-6173 requested inherited execution workspace reuse for 86ccd825-a1e4-4d17-8104-46dc41a1e389, but the workspace could not be restored. Repair or unarchive the referenced execution workspace, or intentionally clear the issue's reuse_existing workspace binding before retrying.";
const WORKSPACE_ID = "86ccd825-a1e4-4d17-8104-46dc41a1e389";

describe("parseInheritedWorkspaceReuseUnavailable", () => {
  it("matches the verbatim reuse-unavailable shape and prefers the bound workspace id", () => {
    expect(parseInheritedWorkspaceReuseUnavailable(VERDICT_MESSAGE, WORKSPACE_ID)).toBe(WORKSPACE_ID);
  });

  it("matches the restore-failed cause variant", () => {
    const message =
      "Issue NFM-1 requested inherited execution workspace reuse for 86ccd825-a1e4-4d17-8104-46dc41a1e389, but the workspace could not be restored because git worktree add failed with exit code 128. Inspect the referenced execution workspace restore/provision logs.";
    expect(parseInheritedWorkspaceReuseUnavailable(message, WORKSPACE_ID)).toBe(WORKSPACE_ID);
  });

  it("falls back to extracting the workspace id from the message when no binding exists", () => {
    expect(parseInheritedWorkspaceReuseUnavailable(VERDICT_MESSAGE, null)).toBe(WORKSPACE_ID);
  });

  it("prefers the current binding over a stale message id", () => {
    const rebound = "0f0e0d0c-0b0a-4918-8271-615243badcfe";
    expect(parseInheritedWorkspaceReuseUnavailable(VERDICT_MESSAGE, rebound)).toBe(rebound);
  });

  it("rejects unknown setup_failed shapes (fail-closed)", () => {
    expect(parseInheritedWorkspaceReuseUnavailable("spawn git ENOENT", WORKSPACE_ID)).toBeNull();
    expect(parseInheritedWorkspaceReuseUnavailable(null, WORKSPACE_ID)).toBeNull();
    expect(parseInheritedWorkspaceReuseUnavailable(undefined, WORKSPACE_ID)).toBeNull();
    expect(parseInheritedWorkspaceReuseUnavailable("", null)).toBeNull();
  });

  it("rejects the reuse shape when neither the binding nor a parseable id exists", () => {
    const message =
      "Issue NFM-2 requested inherited execution workspace reuse for unknown workspace, but the workspace could not be restored. Repair or unarchive the referenced execution workspace.";
    expect(parseInheritedWorkspaceReuseUnavailable(message, null)).toBeNull();
  });

  it("rejects messages that only partially resemble the reuse shape", () => {
    expect(
      parseInheritedWorkspaceReuseUnavailable(
        "workspace could not be restored after the crash",
        WORKSPACE_ID,
      ),
    ).toBeNull();
  });
});

const baseInput = {
  errorCode: "setup_failed" as string | null,
  runError: VERDICT_MESSAGE as string | null | undefined,
  boundWorkspaceId: WORKSPACE_ID as string | null | undefined,
  recheckAttemptSpent: false,
  workspaceAvailable: true,
};

describe("decideSetupFailedWorkspaceRecheck", () => {
  it("enqueues exactly one bounded continuation when the precondition is repaired", () => {
    expect(decideSetupFailedWorkspaceRecheck(baseInput)).toEqual({ kind: "enqueue_recheck" });
  });

  it("re-blocks non-setup_failed non-retryable codes (unknown shapes fail closed)", () => {
    expect(
      decideSetupFailedWorkspaceRecheck({ ...baseInput, errorCode: "budget_exhausted" }),
    ).toEqual({ kind: "reblock", reason: "not_setup_failed" });
  });

  it("re-blocks setup_failed errors that do not match the reuse shape", () => {
    expect(
      decideSetupFailedWorkspaceRecheck({ ...baseInput, runError: "spawn git ENOENT" }),
    ).toEqual({ kind: "reblock", reason: "precondition_shape_unrecognized" });
  });

  it("re-blocks when the recheck attempt is already spent (the terminal run was itself a recheck)", () => {
    expect(
      decideSetupFailedWorkspaceRecheck({ ...baseInput, recheckAttemptSpent: true }),
    ).toEqual({ kind: "reblock", reason: "recheck_budget_spent" });
  });

  it("re-blocks when the bound workspace is still unavailable", () => {
    expect(
      decideSetupFailedWorkspaceRecheck({ ...baseInput, workspaceAvailable: false }),
    ).toEqual({ kind: "reblock", reason: "workspace_still_unavailable" });
  });

  it("re-blocks when no workspace id can be resolved from the binding or the message", () => {
    expect(
      decideSetupFailedWorkspaceRecheck({
        ...baseInput,
        boundWorkspaceId: null,
        runError:
          "Issue NFM-2 requested inherited execution workspace reuse for unknown workspace, but the workspace could not be restored. Repair or unarchive the referenced execution workspace.",
      }),
    ).toEqual({ kind: "reblock", reason: "precondition_shape_unrecognized" });
  });

  it("enqueues when the binding is gone but the message names a workspace that is available again", () => {
    expect(
      decideSetupFailedWorkspaceRecheck({ ...baseInput, boundWorkspaceId: null }),
    ).toEqual({ kind: "enqueue_recheck" });
  });
});
