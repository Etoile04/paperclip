-- NFM-6118: churn-immune persistence clock for the adapter-error silence
-- watchdog surface (NFM-6116 Mechanic 2, surface (c) QA follow-up).
--
-- Timer-opted agents have `claimDueTimerHeartbeat` bump `updated_at` (and
-- `last_heartbeat_at`) on every interval claim with no status write, and
-- `evaluateAgentInvokability` does not block on status='error'. The
-- watchdog's 30-min adapter-error persistence gate therefore churns and the
-- surface can stay dark for a timer-opted agent sitting in error. This
-- column records when the agent actually ENTERED `status = 'error'` (stamped
-- by the status transition writers, cleared on leaving error) so the gate
-- can age on error duration instead of row touches.
--
-- Null on rows already sitting in error when this migration lands; the
-- watchdog coalesces to `updated_at` for those, which preserves the previous
-- behavior for non-churning legacy rows.
--
-- Replay safety: ADD COLUMN IF NOT EXISTS, matching the 0127 convention.

ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "error_entered_at" timestamp with time zone;
