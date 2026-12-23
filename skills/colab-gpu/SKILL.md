---
name: colab-gpu
description: "Check or start csearch’s Colab GPU via /colab-gpu; startup requires user confirmation."
---

# Check and start a Colab GPU
The colab-status extension manages csearch and Jev GPUs. Explain results only. Do not read the session file containing API keys or run `csearch up` or `uv run ... csearch.py up` yourself.

## Procedure
1. Direct the user to `/colab-gpu` for a single check and status/notification refresh. `/colab-gpu status` is read-only without a dialog.
2. If `colab_session.json` in `$CSEARCH_HOME` (default `~/.csearch`) is missing, say so and stop. If online, relay the localized status, e.g. `GPU: A100 online · idle release in N min` or `GPU: A100 켜짐 · 유휴 반납까지 N분`. No type: `GPU online` / `GPU 켜짐`. Keep other sessions such as ` + A100(evalgpu)` and show CU only if available. During startup give only the PID and log.
3. Off or blocked: the "Start GPU" / "GPU 켜기" dialog discloses CU consumption. The extension starts once in the background only after user confirmation. `▶ Start GPU (click)` / `▶ GPU 켜기 (클릭)` opens the same prompt. If blocked, show the status first: `GPU connection blocked · run colab down, then up` / `GPU 연결 막힘 · colab down 후 up 필요`. The extension clears stale SSH (429) once via `colab ssh --force` to reconnect; it starts a fresh runtime after release.
4. On failure report only the log path from `GPU start failed · click to retry (Log: <path>)` / `GPU 켜기 실패 · 다시 클릭 (로그: <path>)`. No automatic retries.
