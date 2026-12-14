> **Additional context needed**: target platforms/devices and usage contexts.

Adapt an existing **native** design (`ios` / `android` / `adaptive`) to another device class, orientation, platform, or origin by rethinking it for the new context inside the conventions of [ios.md](ios.md) / [android.md](android.md); read the target platform's reference before planning if Setup hasn't.

## Assess

1. **Source:** designed for what (phone-only, portrait-only, one platform's idioms, a website)?
2. **Target:** device class (phone, tablet, foldable), orientation, platform, posture (one-handed on the go vs two-handed at rest).
3. **What breaks:** navigation that doesn't fit, layouts that stretch instead of restructure, gestures or controls missing there.

## Strategies

- **Phone → tablet:** restructure, don't stretch; switch structure with size classes (iOS) / window size classes (Android). Tab bar stays or becomes an iPad sidebar; Android navigation bar becomes a rail or drawer on expanded width. Use the width: split view / master-detail, multi-column grids, popovers where phones used sheets. Split View and multi-window can give a phone-width window on a tablet; size-class layout handles both.
- **Orientation and foldables:** landscape restructures (side-by-side panes, repositioned controls), never clips or letterboxes; lock orientation only when the task demands. Android foldables: react to posture and hinge via window size classes; test folded, unfolded, tabletop.
- **iOS ↔ Android:** translate idioms, never transplant:

| iOS | Android |
|---|---|
| Tab bar | Navigation bar / rail / drawer |
| Edge-swipe back, back chevron | Predictive Back gesture / button |
| Switch, segmented control, system pickers | Material switch, chips, Material pickers |
| Action sheet | Bottom sheet / Material dialog |
| SF Symbols, SF Pro, Dynamic Type | Material Symbols, Roboto, sp scaling |
| Semantic system colors, materials | Material color roles, tonal elevation |
| System push/sheet transitions | Container transform, shared-axis, fade-through |

  Rebuild navigation and controls in the target's vocabulary; carry the brand's expressive layer (palette intent, type accent, motion personality) through the target's theming system.
- **Web → native:** reconform, don't reflow: platform navigation, platform controls instead of HTML-shaped ones, touch-first instead of hover, Dynamic Type / sp instead of px. The platform reference's slop test is the acceptance bar.

## Implement & verify

- Drive structure from size classes / window size classes, never device-model checks.
- Respect safe areas and window insets in every new configuration (notch, hinge, status bar, keyboard).
- Simulators for breadth, then hardware: at least one phone and one tablet per shipped platform, both orientations, split-screen where supported.

When the adaptation feels native to each context, hand off to `{{command_prefix}}impeccable polish` for the final pass.

**NEVER**: ship a stretched phone layout on a tablet; port one platform's controls or navigation onto the other; hide core functionality on smaller devices; lock orientation to dodge a layout bug; trust simulators alone (posture, gestures, performance need hardware).

<!-- Condensed by Xiegent. -->
