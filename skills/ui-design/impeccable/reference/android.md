# Android platform

For native Android apps: Jetpack Compose, Android Views, React Native, Expo, Flutter shipping to Android hardware. On native, Material Design 3 governs structure, navigation, and interaction in every mode; brand expresses through Material's theming (color roles, type scale, shape, motion). A Material-everywhere cross-platform app that also ships to iPhone still owes iOS its OS guarantees there: safe-area insets, Reduce Motion, edge-swipe back.

## Slop test

Would a fluent Android user trust this app, or trip on off-spec components? The common tell is an iOS app in Android's skin: bottom-only navigation copied from iPhone, a back arrow that ignores system Back, Cupertino-shaped switches and dialogs. Follow Material 3 components and theme the brand through them.

## Layout & structure

- **Material navigation matched to size**: navigation bar (bottom, 3–5 destinations) on compact width; rail or drawer on expanded. Never ship the phone bottom bar untouched on a tablet. <!-- rule:android-layout-adaptive-nav -->
- **System Back always works**: honor the predictive Back gesture and button; never trap or hijack. <!-- rule:android-layout-system-back -->
- **Edge-to-edge with window insets** (status bar, navigation bar, display cutout, IME) so content never hides behind system bars or the keyboard. <!-- rule:android-layout-window-insets -->
- **Top app bar for screen context**; pair with a FAB when the screen has one primary action. <!-- rule:android-layout-top-app-bar -->

## Touch targets

- **48×48 dp minimum**, at least 8 dp apart. <!-- rule:android-touch-target-48dp -->

## Typography

- **Material type scale**: Display, Headline, Title, Body, Label (large/medium/small); map text to roles, never hand-pick sizes per screen. <!-- rule:android-typo-type-scale -->
- **Roboto is the system face**; theme a brand face in through the type scale, keeping body, labels, controls legible and consistent. <!-- rule:android-typo-system-font -->
- **sp units, never fixed px**, so type follows the system font-size setting. <!-- rule:android-typo-scalable-sp -->

## Color & theming

- **Material color roles** (primary, on-primary, surface, surface-variant, secondary-container, outline, error) resolve light/dark and contrast variants; raw hex breaks there. <!-- rule:android-color-role-tokens -->
- **Dynamic Color (Material You)** where it fits: scheme from the wallpaper on Android 12+, with a static fallback. <!-- rule:android-color-dynamic-color -->
- **Dark theme is a first-class scheme**; design and test it, never a quick invert. <!-- rule:android-color-dark-theme -->
- **Tonal elevation** via standard surface tonal levels (plus shadow where appropriate); no arbitrary drop shadows. <!-- rule:android-color-tonal-elevation -->

## Components & motion

- **Material components**: buttons (filled / tonal / outlined / text), FAB, switches, chips, snackbars, bottom sheets, dialogs, navigation bar/rail/drawer. Never port iOS controls or invent equivalents. <!-- rule:android-components-material -->
- **One FAB, one primary action**; never stack FABs or spend one on a secondary task. <!-- rule:android-components-single-fab -->
- **Snackbars for transient feedback** (actionable when useful; never a toast); dialogs only for decisions that must interrupt. <!-- rule:android-components-snackbar -->
- **Material motion**: container transform, shared-axis, fade-through, standard easing and durations; honor Remove animations with a crossfade or instant cut. <!-- rule:android-motion-material-and-reduce -->

## Verifying the build

- **Screenshots come from the emulator or a connected device, never a browser.** Build and install, then `adb exec-out screencap -p > <path>` (`adb -s <serial>` when several are attached). Capture every shipped device class (at least one phone; one tablet when tablets are a target) and write files where the review flow expects them. <!-- rule:android-verify-emulator-capture -->
- **Dark theme and font scale belong in the pass.** `adb shell cmd uimode night yes` flips the theme; `adb shell settings put system font_scale 1.3` exposes clipped labels; read both settings first (`adb shell cmd uimode night`, `adb shell settings get system font_scale`) and restore them after; with several targets, add the capture's `-s <serial>` to these commands. <!-- rule:android-verify-theme-and-scale -->
- **Emulators give breadth; gestures, refresh rates, and performance need hardware.** State which produced the evidence. <!-- rule:android-verify-hardware-honesty -->

<!-- Condensed by Xiegent. -->
