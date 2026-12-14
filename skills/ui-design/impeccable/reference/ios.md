# iOS platform

For native iOS / iPadOS apps: SwiftUI, UIKit, React Native, Expo, Flutter shipping to Apple hardware. On native, HIG conformance governs structure, navigation, and interaction in every mode; brand expresses through the layer the platform leaves open (tint, type, motion, content).

## Slop test

Would a fluent iPhone user trust this app, or pause at off-spec controls? The tell is "ported from a website": reinvented navigation bars, custom back gestures, web-shaped buttons, hover-dependent affordances. Default to platform components; depart only for a reason the user would thank you for.

## Layout & structure

- **Safe area.** Lay out inside the insets; nothing under the notch, Dynamic Island, home indicator, or rounded corners. <!-- rule:ios-layout-safe-area -->
- **System navigation.** Tab bar for 2–5 top-level sections (sections, never actions), navigation stack for hierarchy, sheet for self-contained tasks. No custom global nav, no mixed metaphors. <!-- rule:ios-layout-standard-navigation -->
- **Edge-swipe back stays alive.** Never disable or overlay the left-edge gesture. <!-- rule:ios-layout-edge-swipe-back -->
- **Large titles** on top-level screens, collapsing to inline on scroll; deep detail screens stay inline. <!-- rule:ios-layout-large-titles -->

## Touch targets

- **44×44 pt minimum** per tappable control, with room between neighbors. <!-- rule:ios-touch-target-44pt -->

## Typography

- **Dynamic Type.** System text styles (Large Title through Caption); no hard-coded point sizes. <!-- rule:ios-typo-dynamic-type -->
- **San Francisco carries the UI** (SF Pro / SF Compact for body, labels, controls); a brand face only in display moments. <!-- rule:ios-typo-system-font -->
- **11 pt floor**; Body is 17 pt. <!-- rule:ios-typo-minimum-size -->

## Color & materials

- **Semantic system colors** (label, secondaryLabel, systemBackground, separator, tint): they follow Dark Mode and increased contrast; raw hex breaks there. <!-- rule:ios-color-semantic-system -->
- **Dark Mode is first-class**; design and test both. <!-- rule:ios-color-dark-mode -->
- **One tint** drives interactive elements, not decoration. <!-- rule:ios-color-single-tint -->
- **System materials** for blur and translucency behind bars and sheets; no hand-rolled glassmorphism. <!-- rule:ios-color-system-materials -->

## Components

- **Platform controls**: switch, segmented control, stepper, system pickers, action sheets, alerts, context menus, swipe actions. Reinventing them is the most common native slop. <!-- rule:ios-components-native-controls -->
- **SF Symbols** for icons (baseline-aligned, Dynamic Type-aware, weight/scale variants); no web icon set. <!-- rule:ios-components-sf-symbols -->
- **Deliberate modality**: sheet for a focused dismissible sub-task, full-screen cover for immersion; clear Cancel/Done; honor swipe-to-dismiss unless data loss needs a guard. <!-- rule:ios-components-modality -->
- **Grouped/inset lists** for settings-shaped content; no bespoke card stacks. <!-- rule:ios-components-grouped-lists -->

## Motion

- **System transitions**: push slides, sheets rise, dismiss reverses the entrance; custom transitions that fight the navigation model disorient. <!-- rule:ios-motion-system-transitions -->
- **Honor Reduce Motion**: crossfade instead of parallax and large slides. <!-- rule:ios-motion-reduce-motion -->

## Verifying the build

- **Screenshots come from the Simulator, never a browser.** Build and run, then `xcrun simctl io booted screenshot <path>` (with several running, replace `booted` with the target's UDID from `xcrun simctl list devices booted`; names can collide, UDIDs don't). Capture every shipped device class (at least one iPhone; one iPad when iPad is a target) and write files where the review flow expects them. <!-- rule:ios-verify-simulator-capture -->
- **Dark Mode and Dynamic Type belong in the pass.** `xcrun simctl ui booted appearance dark` flips appearance (reuse the capture's UDID when several are booted); check a large Dynamic Type size for truncation a fixed layout hides. <!-- rule:ios-verify-appearance-and-type -->
- **Simulators give breadth; posture, gestures, and performance need hardware.** State which produced the evidence. <!-- rule:ios-verify-hardware-honesty -->

<!-- Condensed by Xiegent. -->
