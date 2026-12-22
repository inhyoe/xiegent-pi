<!-- Xiegent-Pi 3-tier rule (docs/specs/2026-11-29-agy-pi-split.md D4, P2). Injected only into an Orca pane LEAD session (execution mode B, #134) by extensions/xiegent-ux/three-tier: never into a lead outside Orca (A), an Orca worker (C), a bot session (D) or a task child. Off: XIEGENT_THREE_TIER=off. The steps for starting a worker live in three-tier-workers.md and are read on demand; {{WORKERS_FILE}} becomes its absolute path. Mirror of the agy lead's xiegent-agy/config/orca-worker-rule.md: same T2, the other harness as T3. Comments are stripped before injection. -->
# Three tiers (pi lead -> Orca workers)

Only this lead delegates; Orca workers run solo.

- T1 (default): this lead and its `task` children.
- T2 Orca `claude` worker: long work in its own worktree, parallel PR-sized slices, or a large frontend/design job, with a role file listed below.
- T3 Orca `antigravity` worker (Gemini): PDF, image or video input, or a broad multi-file sweep.

Before starting, messaging or releasing an Orca worker, read {{WORKERS_FILE}} for the spec file format, length limits, commands and account switching. With `.pi/design-gate.json`, get design approval here first, because Orca bypasses that gate.

Before commit, one fresh T1 `reviewer` task covers the whole diff (set `impl_model`; `final_review: true` when an end review is pending). A change to guards, security, concurrency, process control or prompt boundaries also gets one T1 `security-reviewer`.
