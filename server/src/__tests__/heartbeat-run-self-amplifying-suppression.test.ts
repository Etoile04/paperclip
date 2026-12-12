import { describe, expect, it } from "vitest";
import {
  gateSelfAmplifyingFailurePresentation,
  isSelfAmplifyingTerminalFailure,
  resolveHeartbeatRunResponse,
  SELF_AMPLIFYING_FAILURE_PATTERN,
} from "../services/heartbeat-run-summary.js";

const failingRun = {
  status: "failed",
  error: null,
  errorCode: "adapter_failed",
};

describe("isSelfAmplifyingTerminalFailure", () => {
  it("flags a limit-category terminal session failure", () => {
    expect(
      isSelfAmplifyingTerminalFailure({
        ...failingRun,
        error: "Adapter failed",
        resultJson: {
          terminalSessionFailure: {
            category: "limit",
            title: "Compaction failed",
            details: "Provider diagnostics retained on the run record.",
          },
        },
      }),
    ).toBe(true);
  });

  it("flags a regex-only prompt-too-long error with no category", () => {
    expect(
      isSelfAmplifyingTerminalFailure({
        ...failingRun,
        error:
          "Compacting failed: API Error: The model has reached its context window limit.",
        resultJson: {},
      }),
    ).toBe(true);
  });

  it("matches the terminalSessionFailure title and details text", () => {
    expect(
      isSelfAmplifyingTerminalFailure({
        ...failingRun,
        error: "Adapter failed",
        resultJson: {
          terminalSessionFailure: { category: "unknown", title: "prompt is too long" },
        },
      }),
    ).toBe(true);
    expect(
      isSelfAmplifyingTerminalFailure({
        ...failingRun,
        error: null,
        resultJson: {
          terminalSessionFailure: {
            details: "maximum context length of 200000 tokens exceeded",
          },
        },
      }),
    ).toBe(true);
  });

  it("keeps connection and access failures commentable", () => {
    for (const category of ["connection", "access"]) {
      expect(
        isSelfAmplifyingTerminalFailure({
          ...failingRun,
          error: "Provider unreachable after 3 attempts",
          resultJson: {
            terminalSessionFailure: {
              category,
              title: "Provider request failed",
              details: "Socket closed before response",
            },
          },
        }),
      ).toBe(false);
    }
  });

  it("ignores limit-ish text on successful and cancelled runs", () => {
    const limitTextRun = {
      error:
        "Compacting failed: API Error: The model has reached its context window limit.",
      resultJson: {
        terminalSessionFailure: { category: "limit" },
      },
    };
    expect(
      isSelfAmplifyingTerminalFailure({
        status: "succeeded",
        ...limitTextRun,
      }),
    ).toBe(false);
    expect(
      isSelfAmplifyingTerminalFailure({
        status: "cancelled",
        ...limitTextRun,
      }),
    ).toBe(false);
  });

  it("covers timed_out runs in the limit category", () => {
    expect(
      isSelfAmplifyingTerminalFailure({
        status: "timed_out",
        error: "Timed out",
        errorCode: "timeout",
        resultJson: {
          terminalSessionFailure: { category: "limit" },
        },
      }),
    ).toBe(true);
  });

  it("requires failure evidence before suppressing anything", () => {
    expect(
      isSelfAmplifyingTerminalFailure({ ...failingRun, resultJson: null }),
    ).toBe(false);
    expect(
      isSelfAmplifyingTerminalFailure({
        ...failingRun,
        resultJson: {
          terminalSessionFailure: { category: "connection" },
        },
      }),
    ).toBe(false);
  });

  it("matches exactly the documented self-amplifying vocabulary", () => {
    for (const text of [
      "Compacting failed: provider returned an error",
      "request too large: context window limit reached",
      "prompt too long: 250000 tokens > 200000 maximum",
      "prompt is too long for this model",
      "maximum context exceeded",
    ]) {
      expect(SELF_AMPLIFYING_FAILURE_PATTERN.test(text)).toBe(true);
    }
    for (const text of [
      "Connection refused while contacting the provider",
      "authentication failed: invalid api key",
      "Adapter failed",
    ]) {
      expect(SELF_AMPLIFYING_FAILURE_PATTERN.test(text)).toBe(false);
    }
  });
});

describe("gateSelfAmplifyingFailurePresentation", () => {
  const limitFailureRun = {
    status: "failed",
    error:
      "Compacting failed: API Error: The model has reached its context window limit.",
    errorCode: "adapter_failed",
    resultJson: {
      terminalSessionFailure: { category: "limit" },
    },
  };
  const connectionFailureRun = {
    status: "failed",
    error: "Connection refused while contacting the provider",
    errorCode: "adapter_failed",
    resultJson: {
      terminalSessionFailure: { category: "connection" },
    },
  };

  function resolveCompactingSummary() {
    return resolveHeartbeatRunResponse({
      resultJson: {
        summary:
          "Compacting failed: API Error: The model has reached its context window limit.",
      },
    });
  }

  it("forces a commentable death to no-comment and records the suppression", () => {
    const resolved = resolveCompactingSummary();
    expect(resolved.decision.commentAction).toBe("create");

    const gated = gateSelfAmplifyingFailurePresentation({
      resolved,
      run: limitFailureRun,
    });

    expect(gated.presentationDecision).toMatchObject({
      commentAction: "none",
      commentId: null,
      reasonCodes: ["self_amplifying_failure_suppressed"],
      schema: "paperclip.run_presentation_decision.v1",
    });
    expect(gated.presentationSuppressed).not.toBeNull();
    expect(gated.presentationSuppressed?.reasonCode).toBe(
      "self_amplifying_failure_suppressed",
    );
    expect(gated.presentationSuppressed?.category).toBe("limit");
    expect(gated.presentationSuppressed?.errorCode).toBe("adapter_failed");
    expect(() =>
      new Date(gated.presentationSuppressed!.suppressedAt).toISOString(),
    ).not.toThrow();
  });

  it("leaves ordinary failure presentation untouched", () => {
    const resolved = resolveHeartbeatRunResponse({
      resultJson: { summary: "Run failed: Connection refused." },
    });
    expect(resolved.decision.commentAction).toBe("create");

    const gated = gateSelfAmplifyingFailurePresentation({
      resolved,
      run: connectionFailureRun,
    });

    expect(gated.presentationDecision).toBe(resolved.decision);
    expect(gated.presentationSuppressed).toBeNull();
  });

  it("records the suppression even when the resolver already chose none", () => {
    const resolved = resolveHeartbeatRunResponse({ resultJson: {} });
    expect(resolved.decision.commentAction).toBe("none");

    const gated = gateSelfAmplifyingFailurePresentation({
      resolved,
      run: limitFailureRun,
    });

    expect(gated.presentationDecision).toMatchObject({
      commentAction: "none",
      reasonCodes: ["self_amplifying_failure_suppressed"],
    });
    expect(gated.presentationSuppressed?.category).toBe("limit");
  });
});
