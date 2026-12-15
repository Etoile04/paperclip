import { describe, expect, it } from "vitest";
import { contextLinkageFromSnapshot } from "./heartbeat-run-context-linkage.js";

// NFM-6200: the denormalized linkage columns must mirror the snapshot keys
// raw — the historical JS readers kept empty strings verbatim (`'' ?? other`
// stays `''`) and only fell through to the sibling key on null/undefined, so
// the column contract has to preserve exactly that distinction.
describe("contextLinkageFromSnapshot", () => {
  it("mirrors string keys verbatim", () => {
    expect(contextLinkageFromSnapshot({ issueId: "i-1", taskId: "t-1" })).toEqual({
      contextIssueId: "i-1",
      contextTaskId: "t-1",
    });
  });

  it("preserves empty-string keys instead of falling through", () => {
    expect(contextLinkageFromSnapshot({ issueId: "", taskId: "t-1" })).toEqual({
      contextIssueId: "",
      contextTaskId: "t-1",
    });
  });

  it("returns null for absent keys", () => {
    expect(contextLinkageFromSnapshot({ wakeReason: "timer" })).toEqual({
      contextIssueId: null,
      contextTaskId: null,
    });
  });

  it("returns null for non-string key values", () => {
    expect(contextLinkageFromSnapshot({ issueId: 42, taskId: { id: "t" } })).toEqual({
      contextIssueId: null,
      contextTaskId: null,
    });
  });

  it("tolerates null and undefined snapshots", () => {
    expect(contextLinkageFromSnapshot(null)).toEqual({ contextIssueId: null, contextTaskId: null });
    expect(contextLinkageFromSnapshot(undefined)).toEqual({ contextIssueId: null, contextTaskId: null });
  });
});
