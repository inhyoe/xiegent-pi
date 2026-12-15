One-time live-mode project setup, loaded from [live.md](live.md) only when `impeccable live` reports `config_missing` / `config_invalid`, `configDrift` needs handling, or the config lacks `cspChecked`.

## Write the config

Create the file at the `path` the boot reported (default `.impeccable/live/config.json`):

```json
{
  "files": ["<path-or-glob>", "<path-or-glob>", ...],
  "exclude": ["<optional-glob>", ...],
  "insertBefore": "</body>",
  "commentSyntax": "html",
  "cspChecked": true
}
```

- `files`: the HTML files the browser actually loads (source or generated; wrap has its own generated-file guard). Literal paths or globs, project-root-relative with forward slashes. `**` = any number of segments (including zero), `*` = within a segment, `?` = one character.
- `exclude` (optional): skips files a `files` glob would include (email templates, demo fixtures).
- `cspChecked`: records that the CSP step ran; absent on first setup.
- `**/node_modules/**` and `**/.git/**` are always excluded.

| Framework | `files` | `insertBefore` | `commentSyntax` |
|-----------|---------|----------------|-----------------|
| SPA with single shell (Vite / React / Plain HTML) | `["index.html"]` | `</body>` | `html` |
| Next.js (App Router) | `["app/layout.tsx"]` | `</body>` | `jsx` |
| Next.js (Pages) | `["pages/_document.tsx"]` | `</body>` | `jsx` |
| Nuxt | `["app.vue"]` | `</body>` | `html` |
| Svelte / SvelteKit | `["src/app.html"]` | `</body>` | `html` |
| TanStack Router (SPA, Vite) | `["index.html"]` | `</body>` | `html` |
| TanStack Start (SSR) | `["src/routes/__root.tsx"]` | `<Scripts` | `jsx` |
| Astro | `[" <root layout .astro>"]` | `</body>` | `html` |
| Multi-page (separate HTML per route) | `["public/**/*.html"]` glob over the served dir | `</body>` | `html` |

Pick an anchor present in every file (`</body>` almost always works); `insertAfter` matches after a line. Prefer a glob for multi-page sites so new pages are picked up. For generator-built pages the inject lasts only until the next regeneration: re-run `impeccable live` after each build (accept is unaffected; it writes true source via the fallback flow).

**Adapters (auto-detected at inject).** Each inject is recorded in `.impeccable/live/inject-journal.json`; the next inject or remove heals artifacts left by a crash or wrong-directory stop. SvelteKit, Nuxt, and TanStack Start server-render their document shell, so `impeccable live-inject` routes them to an adapter instead of a raw `<script>`: SvelteKit = dev-only root component from `+layout.svelte`; Nuxt = dev-only `.client.ts` plugin; TanStack Start = generated dev-only `ImpeccableLiveRoot` in `__root`. `files` stays a detection/CSP hint, not the insertion site. A plain TanStack Router SPA takes the baseline Vite path.

## Config drift

Each boot scans common page roots (`public/`, `src/`, `app/`, `pages/`) for HTML not covered by `files`; they appear as `configDrift.orphans` with a hint (`null` = no drift). Tell the user once per session which files are uncovered and offer to add them or switch `files` to a glob. Never auto-update the config.

## CSP detection (first-time only)

Keep every allowance development-only (including manual middleware and meta-tag edits). Never change a deployed production site's CSP for the localhost helper; see [live.md](live.md) for production inspection. If `config.cspChecked === true`, skip this section.

```bash
sh "<skill-base-dir>/scripts/impeccable" detect-csp
```

Output `{ shape, signals }`:
- **`null`**: no CSP; write the config with `cspChecked: true` and stop.
- **`append-arrays`**: structured directive arrays; auto-patchable (monorepo helpers with `additionalScriptSrc`/`additionalConnectSrc`, SvelteKit `kit.csp.directives`, Nuxt `nuxt-security`).
- **`append-string`**: literal value string; auto-patchable (inline `next.config.*` `headers()`, Nuxt `routeRules`).
- **`middleware`** / **`meta-tag`**: not auto-patched. Show the detected files, ask the user to add `http://localhost:8400` to `script-src` and `connect-src`, mark `cspChecked: true`, proceed.

### Consent prompt (use this phrasing)

> **CSP patch needed.** I detected a Content Security Policy in your project that blocks `http://localhost:8400`: the live picker won't load without an allowance. Here's the change I'd make:
>
> ```diff
> [file: <patchTarget>]
> [exact diff, 2-5 lines]
> ```
>
> It's guarded by `NODE_ENV === "development"` so the extra entry only appears in dev and never reaches production. You can remove it any time by reverting this file. Apply? [y/n]

"No": skip the patch, say live will not work until the allowance is added manually, still write `cspChecked: true`. "Yes": apply the shape's patch, then write `cspChecked: true`.

### append-arrays

Declare near the top of the file holding the CSP arrays, then append `...__impeccableLiveDev` to the script-src and connect-src arrays:

```ts
// Dev-only allowance so impeccable live mode can load. Guarded by NODE_ENV.
const __impeccableLiveDev =
  process.env.NODE_ENV === "development" ? ["http://localhost:8400"] : [];
```

Where: Next.js + monorepo helper: the *app's* `next.config.*` (not the shared helper), `additionalScriptSrc` / `additionalConnectSrc`. SvelteKit: `svelte.config.js`, `kit.csp.directives['script-src']` and `['connect-src']`. Nuxt + nuxt-security: `nuxt.config.*`, `security.headers.contentSecurityPolicy['script-src']` and `['connect-src']`. Reference outputs: [nextjs-turborepo/expected-after-patch.ts](https://github.com/pbakaus/impeccable/blob/8dac6ae7e020c43ab10ce9b41939f6fd42627b96/tests/framework-fixtures/nextjs-turborepo/expected-after-patch.ts), [sveltekit-csp/expected-after-patch.js](https://github.com/pbakaus/impeccable/blob/8dac6ae7e020c43ab10ce9b41939f6fd42627b96/tests/framework-fixtures/sveltekit-csp/expected-after-patch.js). Idempotent: if `__impeccableLiveDev` already exists, only mark `cspChecked: true`.

### append-string

Declare a dev-only string and interpolate it at both directives (leading space; convert literals to template strings):

```ts
// Dev-only allowance so impeccable live mode can load.
const __impeccableLiveDev =
  process.env.NODE_ENV === "development" ? " http://localhost:8400" : "";
```

- `script-src 'self' 'unsafe-inline'` → `` `script-src 'self' 'unsafe-inline'${__impeccableLiveDev}` ``
- `connect-src 'self'` → `` `connect-src 'self'${__impeccableLiveDev}` ``

Where: Next.js inline `headers()` in `next.config.*`; Nuxt `routeRules['/**'].headers['Content-Security-Policy']` in `nuxt.config.*`. Reference outputs: [nextjs-inline-csp/expected-after-patch.js](https://github.com/pbakaus/impeccable/blob/8dac6ae7e020c43ab10ce9b41939f6fd42627b96/tests/framework-fixtures/nextjs-inline-csp/expected-after-patch.js), [nuxt-csp/expected-after-patch.ts](https://github.com/pbakaus/impeccable/blob/8dac6ae7e020c43ab10ce9b41939f6fd42627b96/tests/framework-fixtures/nuxt-csp/expected-after-patch.ts).

## Troubleshooting

If the user declined the patch and live later fails, their dev CSP blocks `http://localhost:8400`: delete `cspChecked` from `.impeccable/live/config.json` and re-run `impeccable live`; setup asks again. After setup, re-run `impeccable live`.

<!-- Condensed by Xiegent. -->
