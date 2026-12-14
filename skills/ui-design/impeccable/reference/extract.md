# Extract Flow

Find reusable patterns, components, and design tokens, and consolidate them into the design system.

## Step 1: Discover the design system

Find the design system, component library, or shared UI directory; learn its organization, naming, token structure, and import/export conventions.

**CRITICAL**: If none exists, do not create one. STOP and call the AskUserQuestion tool to learn the preferred location and structure.

## Step 2: Identify patterns

In the target area look for: repeated components (3+ uses of buttons, cards, inputs); hard-coded colors, spacing, typography, shadows that should be tokens; inconsistent implementations of one concept; repeated composition patterns (form rows, toolbar groups, empty states); repeated font-size + weight + line-height; repeated easing, duration, keyframes.

Extract only what is used 3+ times with the same intent; premature abstraction is worse than duplication.

## Step 3: Plan

List components to extract, tokens to create, variants needed, names matching existing patterns, and the migration path for current uses. Design systems grow incrementally: extract what is clearly reusable now, not what might be someday.

## Step 4: Extract and enrich

- **Components:** clear props API with sensible defaults, variants, built-in accessibility (ARIA, keyboard, focus), docs and usage examples.
- **Tokens:** clear naming (primitive vs semantic), hierarchy, when to use each.
- **Patterns:** when to use, code examples, variations.

## Step 5: Migrate

Find every instance, replace each with the shared version, test for visual and functional parity, delete the old implementations.

## Step 6: Document

Add components to the library, document token usage and values, add examples and guidelines, update any Storybook or catalog.

**NEVER**:
- Extract one-off, context-specific implementations without generalizing
- Create components so generic they are useless
- Ignore existing design system conventions
- Skip TypeScript types or prop documentation
- Create tokens for every value (tokens need semantic meaning)
- Merge things that differ in intent (two similar-looking buttons with different purposes stay separate)

<!-- Condensed by Xiegent. -->
