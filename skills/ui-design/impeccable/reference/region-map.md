# Region map

A region map names what is actually visible in the approved comp before asset production. It is not a page build or an asset approval.

1. Run `sh "<skill-base-dir>/scripts/impeccable" comp-spec --comp <comp.png> --grid`; open the original and gridded images.
2. Run `sh "<skill-base-dir>/scripts/impeccable" comp-spec --schema` for the JSON fields. Write `regions.json` with a `regions` array; each region needs a stable `id`, `kind`, `note`, and exactly one of `pixelBox`, normalized `box`, or `grid`. Use the original comp's dimensions.
3. Run `sh "<skill-base-dir>/scripts/impeccable" comp-spec --comp <comp.png> --regions regions.json --inspect-map`. Output points to a report, overlay, exact crops and `COMPARE` sheets of masked references. Default prints findings; `--json` prints the whole report, sheet paths in `comparisonSheets`.
4. Open the comparison sheets first, then individual crops for detail. Compare bounds with the original and inspect excluded foreground pixels as well as geometry errors. Every overlapping non-container code box is masked in full, including empty space inside it. Bound separate text elements separately so artwork in the gaps stays visible; a container describes layout extent and never replaces its children. Correct the map and inspect again, each time into a new output directory. Zero errors does not certify crop accuracy; coverage warnings are hints, not proof of completeness.

If the request ends at mapping, stop with the map, inspection report and unresolved findings. To continue a build, measure the inspected map with `comp-spec --comp <comp.png> --regions regions.json` and follow [new-work.md](new-work.md).

`--auto` yields horizontal band scaffolding, not element identification; it is optional and no substitute for authoring a map.

## Containment

`parentId` names an enclosing `container: true` region. Parent and children keep separate IDs and crops; containment never transfers approval.

## What varies independently

Split regions by what varies independently: content the site swaps (room photos, products, people), moving parts (anything a hover or the signature interaction moves), structure (frames, surrounds, ornament). A window with open shutters onto a room is three kinds of region: the surround as a plate with a transparent opening, the room as an image region beneath it, each shutter as its own plate. Overlapping regions are composited in the page. `comp-spec` flags a raster region whose note names a frame and the view it opens onto (`baked-composite`), and the plan and asset review shows it to the user first.

## Painted material

When measuring, `comp-spec` flags a `text`, `control` or `chrome` region (containers included) whose crop looks painted (`painted-pixels`: many colours, soft gradients) and lists it in its summary. The plan and asset review shows flagged regions, and those marked `codeDrawn` (painted material you chose to draw in code), to the user first. Don't leave the catch to them: a region that is painted material (a figure, a photograph, a metal or paper surface) is classified `plate`, `image` or `texture` now.

Comp crops are reference evidence only, never production assets; the map inspector marks its PNGs as comp-derived.

<!-- Condensed by Xiegent. -->
