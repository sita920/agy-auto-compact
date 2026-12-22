# AGY Auto Compact Rules

- Before automatic context compaction triggers (or whenever finalizing major architecture decisions, invariants, file contracts, or constraints), call `compact_pin_fact` so those facts are preserved in the compact capsule and re-hydrated after checkpoints.
- Use `compact_status` at any time to inspect the current context watermark, policy thresholds, and capsule state.
- If you receive `[AUTO-COMPACT HARD_GUARD]`, finish the current step cleanly and yield without starting new long tool chains so automatic compaction can proceed safely at the idle boundary.
