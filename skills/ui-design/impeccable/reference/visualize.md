# Visualize: Direction Comps & Asset Production

Load this from [new-work.md](new-work.md) on a comp-led build when image generation is available (a harness-native tool or the API fallback `impeccable context` reports). A code-led contract skips this file by design; do not load it then. PRODUCT.md is a precondition; DESIGN.md is one only on an established world (a new or replacement world writes it at the finish). The MODE RULES block (COMPS) that concept-seed printed for this surface governs these comps with this file and wins on conflict; with no roll this session, read the mode's file named in [new-work-world.md](new-work-world.md).

A surface-scope structure round that already put three visualized cards before the user (new-work.md, established world) has discharged this round: the locked card's comp is the approved comp, so record the approval and continue at After approval; generate nothing new.

A probe tests composition, narrative, hierarchy, density, focal moment, signature use, and image requirements. Keep the world's palette, typography direction, material language, component character, imagery stance, and motion grammar fixed (DESIGN.md's on an established world, the chosen direction's on a new one).

## Generate three compositional options

Before the first comp, `impeccable build-phase start --direction <seed reference>` must have run (with `--decision-comp <path>` when the chosen card has one) and its `comps` phase be open. `impeccable generate-image` refuses to write under `.impeccable/mocks/` until start has run; a harness-native image tool is bound by the same order. A comp rendered earlier sits outside the state.

Render three distinct high-fidelity north-star comps of the requested surface under `.impeccable/mocks/`.

- **Option one:** the chosen card's decision comp, when it exists. It stays at its path under `.impeccable/mocks/decision/`, is counted through `--decision-comp`, and is never regenerated; render the other two from the direction in words, not with the first comp as an input image (a reference image anchors layout and the three collapse into one). How two and three vary is the mode's call in its COMPS rules; a tidier version of the first adds no choice. With no decision comp (degraded roll, identity-mode page, a direction pinned without the decision round), render all three here.
- **Frame:** the surface's own viewport: portrait at device size for a native app or mobile-first surface, desktop landscape otherwise.
- **Authorship:** comps are the build thread's own work, never delegated: the thread that writes the prompts holds the direction's context and has seen every comp when the build starts.
- **Paths:** open images by workspace-relative path; sandboxed viewers reject absolute ones.
- **Content:** real content and the surface concepts already developed with the user.
- **Established world:** capture a screenshot of a representative existing page (on a seeded world with no page yet, use the image its DESIGN.md names under `Reference image:`) and pass it as a reference image (the harness image tool's input image, or `impeccable generate-image --ref`). The prompt leads with the new surface's structure; the reference carries palette, type, and component character. Name what it contributes (chrome, palette, type, component character) and what it must not (its own content: a lifted banner, hero, or card is leakage, not fidelity).

Prompt rules (150 to 300 words, only what the image model cannot know; a prompt that pins everything returns a template):

1. Open with the surface: kind of screen (desktop web app, documentation page, landing page, native app screen at device viewport) for the product by name, edge to edge, crisp readable text, no browser window, device, or desk.
2. Product and visitor's job in plain words, with real content: names, numbers with units, the offer or state, any claim at honest certainty, the next action by name.
3. What leads (summary-led, timeline-led, offer-led, reference-led) and the parts in reading order, a phrase each.
4. The frame in one line: mark and name, navigation, utility controls, far edge, so the comp is a finished screen; a page with no navigation says so.
5. Leave out sizes, positions, colours, and component styling, except a colour, typeface, or brand element the user pinned (that is content).

Look:
- Established world: the screenshot carries the look; add one sentence on what it contributes, nothing more about style.
- Catalog world: attach its board and hero as references (the NEXT line names them; `impeccable generate-image --ref <board> --ref <hero>`, or the image tool's input images) and write one sentence that they are style inspiration adapted into a real working product, layout and content not copied. Describing the style as well overrides the picture.
- No card images: two to four sentences of concrete visual law (ground and main colours and what each does, type voices, the one recognisable signature). No colour lists past the main few, no component-by-component description.

Self-check every render; regenerate on a fail:
- Could it hang as a poster, or reads as a photograph with text? Not a comp.
- Point at the subject: a render depicting the world and nothing of the subject fails however faithful (the deletion usually rides in on an exclusion list); name the subject's content.
- Name the surface's mode from the render with no caption; the visitor's job must be readable from the image alone. Use the job as the prompt's spine.
- Commitment is depth: one dominant move plus supporting material, type, and spacing; other regions hold still at real reading size. A second element competing with the lead at the same scale is shouting; keep the strongest move.

Variation: when the user shortlisted several concepts, spread the three across them. With one direction committed, vary what an image can resolve: what leads, topology, sequence, density, hierarchy, focal composition, interaction framing. Show enough beyond the opening moment to prove the concept can govern the whole surface. Do not generate a palette artifact, ask new atmosphere questions, introduce a different type voice, or invent a motif; if the world cannot support the concept, return to the concept shortlist.

Each comp is a direction test, not a screenshot specification: core UI text, responsive behavior, accessibility, semantics, and interaction states remain implementation work.

## One approval point

Show the three together on the decision page (`impeccable serve-question`, one option per comp with the comp as hero), or in the harness only when it renders images inline; a text-only surface does not count. Ask what should carry forward, what feels false to the world, and whether the concept is approved, combined, revised, or rejected. Then stop and wait. A structured simulated user counts as attended.

No code until the user approves or explicitly delegates. On delegation, choose from the task brief, PRODUCT.md, and DESIGN.md (the chosen direction on a new world) and state the evidence. Approval refines the task concept and never modifies DESIGN.md.

This point has no substitute and no skip. When `ask_user` errors, fall back to the decision page; only after both fail treat the choice as delegated, record it exactly as an approval, and disclose it in your first reply. The finish reviewer treats comp-round comps with no recorded approval as a material finding; decision comps under `.impeccable/mocks/decision/` are the direction round's hand and imply no approval.

After approval, put the approved comp's path in the surface brief and add `"approved": true` to its prompt sidecar (image file name plus `.json`: `a.png` gets `a.png.json`; every comp from `impeccable generate-image` has one; create it if a native tool did not). The sidecar travels with the mocks folder and is what `impeccable build-phase advance` reads to close the comps phase. Summarize the composition and the parts that must not be literalized, return to new-work.md, record the direction contract from the approved concept, and build.

## After approval: the comp becomes a spec

The approved comp is a north star for translation into semantic, responsive, accessible code, never a license to recompose: keeping palette and mood while redrawing topology is a second art direction. Do not rasterize core UI text or controls. Do not substitute a different visual driver after approval without asking.

What the comp shows is measured, not remembered. [new-work-comp.md](new-work-comp.md) runs the build as phases (`impeccable build-phase`); the spec phase turns the comp into region boxes with sampled palettes (`impeccable comp-spec`). The medium of each region follows from the pixels, not from what feels buildable:

- **Raster (`plate` / `image` / `texture`):** a figure, product object, machinery, any illustration with perspective, shading, or drawing skill, and any texture by name (woven cloth, paper grain, fabric, leather, brushed metal).
- **Semantic:** text, controls, chrome, diagrams with countable elements, flat shape systems, anything that must move, scale, or respond.

Writing "CSS" for a sculpted panel's finish, or a many-vertex `clip-path` for a torn edge, quietly deletes the approved design; the detector's organic-clip-path and buried-raster rules and the hero gate's region scores catch it. Dropping an image-native region is a scope decision the user makes at the approval point, never a silent flattening after it. Generated imagery is a material, not a claim: evidence rules bind assertions, specs, testimonials, and photographs presented as real, never render fidelity.

## Plates and provenance

Every raster region's plate is produced in the plates phase, before any page code, in the current thread following [degraded/asset-producer.md](degraded/asset-producer.md): `impeccable comp-spec --crop <id>`, save `impeccable comp-spec --plate-prompt <id>` to a prompt file, pass crop and prompt to the harness image tool, or use `impeccable generate-image --ref <crop.png> --prompt-file <prompt.txt> --out <plate.png> --size <WxH> --quality high`. Cutout (`--background transparent`) and opaque (`--background opaque`) handling, alpha checks, and output directories follow the plates step in new-work-comp.md.

Generation context is part of the asset: after generating any image with any tool, run `sh "<skill-base-dir>/scripts/impeccable" embed-prompt <image> --prompt-file <prompt.txt>` holding the exact string the tool received (`impeccable generate-image` does this itself). `--read` recovers it; `--scan <dir>` lists rasters still missing one. The embedded prompt plus the region's row in the spec is the raster's **provenance**, and every raster the artifact references carries it; a sourced, stock, or pre-existing raster embeds its origin instead. A raster created or replaced later (fix batch, reviewer's rebuild) is produced the same way; a raster a fix abandons is deleted in the same batch.

Convert images with a converter reported by `impeccable generate-image` or `impeccable embed-prompt` (the `IMAGE_TOOLS` line); probe only when it reported none, at most once per session, never per image.

Return to [new-work.md](new-work.md) for the direction contract, the phased build, and the finishing pass.

<!-- Condensed by Xiegent. -->
