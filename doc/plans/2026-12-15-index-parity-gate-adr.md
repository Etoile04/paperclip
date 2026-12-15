# ADR: Automatic post-upgrade migration/index parity gate

Date: 2026-12-15 · Task: NFM-6198 (child of the NFM-6196 parity audit) · Status: accepted

## Context

An instance's applied-migration set can match a running engine's re-authored journal while
its actual schema objects diverge from the chain the build ships. Drizzle reconciles the
journal by statement hashes; a re-authored (renumbered/squashed/adopted) chain hashes
cleanly against a database migrated by an older chain generation, so nothing compares
*schema objects* to *chain-defined sets*. On this instance the gap class recurred twice:

- NFM-6188: a missing expression index made comments-touching routes pay a per-request
  seq scan over `heartbeat_runs` (11.5–12.2 s, size-independent).
- NFM-6196/GAP-1: upstream master's migration `0345` defines two indexes; the fork had
  adopted neither by 12-15. One was fixed live (NFM-6195/PR #57). The second
  (`heartbeat_runs_company_origin_issue_idx`) was never adopted anywhere — measured at
  4.09 s warm / ~10.5 GB buffers per affected request.

The NFM-6196 audit shipped a read-only interim checker (`index_parity_check.py`) and
recommended an engine-integrated gate with a reviewed baseline; the no-check option was
explicitly rejected (two incidents of the same class, seconds per request each).

## Decision

1. Compare **schema objects, not journal rows**. The gate classifies every chain/upstream
   index definition against `pg_index`/`pg_tables`/`pg_constraint` (read-only catalog
   SELECTs only, never DDL).
2. **Wire at the post-migrate step of the boot upgrade path** (`ensureMigrations` in
   `server/src/index.ts`): after pending migrations apply, an unbaselined true-missing
   finding fails the boot loudly with the classified list. Upgrades that apply no
   migrations do not re-run the gate; `pnpm db:parity` covers on-demand runs, and
   `pnpm db:migrate` reports warnings only (dev path stays non-fatal).
3. **Reviewed, dated, re-derivable baseline** (`packages/db/src/index-parity-baseline.ts`)
   for by-design divergences (2026-12-15: 22 true-missing + 50 live-only, all adjudicated
   by the NFM-6196 audit and the 12-14/15 relief follow-up; refreshed after the base
   advanced to fc1629591 — the 0314-declared redaction index entry resolved and was
   pruned, and the nine CONCURRENTLY relief indexes were folded in with reasons). Ids
   are stable hashes of `(rule, source, table, index)`; chain re-authoring invalidates
   ids and the report surfaces stale baseline ids so the baseline gets re-reviewed
   rather than silently rotting.
4. **Upstream-chain coverage is part of the gate**: an upstream index on a table that
   exists here, present in neither chain nor live (the exact `0345`-statement-2
   signature), is the `UPSTREAM-ONLY` warn class. The upstream reference is a local git
   ref (default `upstream/master`, or a pinned snapshot sha) or a materialized snapshot
   directory — never a network fetch. The report prints the upstream tip commit/date so
   snapshot staleness is visible, and says so when no reference is available.
5. **Escape hatch**: `PAPERCLIP_INDEX_PARITY_GATE=warn|off` for operators who must boot
   through a known-drifted state; defaults to `fail`.

## Alternatives considered

- **No automatic check** (rely on audits): rejected — this class produced two silent,
  slow incidents; audits are one-shot and age immediately.
- **Post-upgrade only in the release checklist**: rejected — checklists are procedural,
  not enforced; the boot gate is code and cannot be forgotten.
- **Compare journal timestamps/hashes**: rejected — that is exactly the mechanism that
  fails to alarm on re-authored chains (144/314 rows matched by `when` on this instance
  while the schema diverged).
- **Fail every boot on any divergence**: rejected — by-design divergences exist (fork
  shapes, partition-local indexes); the reviewed baseline separates those from hazards
  so the fatal class stays precise.

## Consequences

- An upgrade landing a chain whose objects do not match the database fails at boot with
  the classified list instead of proceeding silently.
- New by-design divergences (intentional fork shapes, `CONCURRENTLY`-created live-relief
  indexes ahead of their declaring migration) must be added to the baseline with a
  reason — a deliberate, reviewed act.
- The gate is read-only: it never mutates the database, and it never fetches the network.
