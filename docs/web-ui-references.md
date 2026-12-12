# Web UI reference shortlist

Use only the row for a gap in the project's existing UI. These are candidates to inspect, not dependencies to install. Check the relevant version, framework, licence and accessibility behaviour in the project's own documentation or the candidate's official documentation before recommending reuse. If no option fits, specify the behaviour without naming a library.

| Missing capability | Candidates and limits |
|---|---|
| Layout and controls | **shadcn/ui** for component examples, **Tailwind CSS** for utility-based styling, **Radix UI** for interaction primitives such as dialogs. Keep the project's own tokens and focus behaviour. |
| Icons, search, feedback | **Lucide** for a consistent icon set, **cmdk** for a command menu, **Sonner** for transient notices. Keep errors that require action visible outside a toast. |
| Position and motion | **Floating UI** for anchored overlays, **dnd kit** for sorting, **Embla Carousel** for slides. Specify keyboard and non-drag alternatives. |
| Data and emphasis | **Recharts** for charts with a text alternative. Consider **Magic UI** for a single purposeful effect with a reduced-motion fallback. |
| Design review | **Storybook** for component states, **Penpot** for design handoff. The source also names **unslop** without a repository identifier; leave it unresolved rather than guessing a package. |
| Verification | **axe-core** for automated accessibility findings and **Playwright** for browser flows. Neither replaces manual checks. A WebKit run is not proof of a run in Safari on an iPhone. |

For AI interactions, [Beautiful UI](https://beautifului.dev/) and [21st.dev](https://21st.dev/) are possible visual references. Cite only an example you actually saw. For instance, borrow the distinction between a pending and a granted approval, not the example's colour scheme or implementation.

Sources: [web development cards, slides 1–8](https://www.threads.com/@makefamily_/post/DgwHBsmE8fH) and [design brief discussion](https://www.threads.com/@hwanmago/post/Dg15R_Lj48k). The categories are a selection aid, not a claim of compatibility or endorsement.
