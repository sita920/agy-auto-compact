---
name: auto-compact
description: Inspect context watermark, pinned capsule facts, compaction policy, or trigger manual compaction/handoff via AGY Auto Compact MCP tools or sidecar panel.
---

# `/auto-compact` — Context Watermark & Capsule Guide

Use this skill to inspect context utilization, preserve critical facts across compaction boundaries, or manually trigger compaction or handoff.

## Available MCP Tools (`agy-auto-compact_capsule`)

- **`compact_status`**: Check current context watermark (`usedPct`, `promptTokens`, band: `NORMAL` / `PREPARE` / `COMPACT_DUE` / `HARD_GUARD`), active compaction policy, cooldown status, and current capsule summary.
- **`compact_pin_fact`**: Pin critical architectural constraints, invariants, verified decisions, or key file paths into `compact_capsule.json` so they survive checkpoint hydration and session handoff.
- **`compact_now`**: Request immediate compaction using the configured tier preference (`tier1a`, `tier1b`, `tier2`, `tier3`) when context usage is high or before starting a new phase.
- **`compact_handoff`**: Generate a structured handoff capsule and prepare a clean continuation conversation when nearing context limits or switching phases.

## Sidecar Panel

When the AGY Auto Compact sidecar panel is running, you can also view live context watermarks, adjust thresholds (`preparePct`, `compactDuePct`, `hardGuardPct`, `maxAbsolutePromptTokens`), inspect pinned facts, and review compaction history from the plugin panel.
