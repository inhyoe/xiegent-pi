// @orca-managed-pi-extension
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { taskDepth } from './shared/task-env.ts'

export default function (pi: ExtensionAPI): void {
  if (!process.env.ORCA_PANE_KEY || taskDepth() >= 1) return
  pi.on('session_start', async (event, ctx) => {
    if (!process.env.ORCA_PANE_KEY || ctx?.hasUI === false) return
    if ((event as { reason?: unknown }).reason !== 'startup') return
    const prefill = process.env.ORCA_PI_PREFILL
    if (!prefill || typeof ctx?.ui?.setEditorText !== 'function') return
    delete process.env.ORCA_PI_PREFILL
    try {
      ctx.ui.setEditorText(prefill)
    } catch {}
  })
}
