> **Additional context needed**: audience knowledge and emotional state.

Rewrite unclear interface text so users understand what happened, what matters, and what to do next. Preserve factual meaning, product terminology, and brand voice.

## Audit

Read the whole interaction path, not isolated strings. Find: ambiguous nouns, verbs, actions; jargon or assumed knowledge; vague labels, outcomes, states; missing consequences, recovery, timing; inconsistent terminology and capitalization; redundant headings, intros, helper text, confirmations; text that breaks at realistic widths or in translation; tone that ignores stress, risk, success, urgency.

Infer audience and task from context. Ask before changing factual claims, legal meaning, or a possibly domain-specific term.

## Message hierarchy

Per state decide: the one fact needed now; the next action; context that changes the decision; the tone for the moment. Say each idea once: if the heading explains the state, the intro adds new information or goes.

## Rewrite by function

- **Actions/navigation:** specific verb + object unless obvious; label what will happen, not the gesture; one noun and verb per concept product-wide. Destructive: name object and consequence; prefer undo to confirmation when recovery is safe; if confirming, name the action in both message and button (not `Yes`, `No`, `OK`, `Submit`).
- **Forms:** persistent labels (placeholders are examples); format and eligibility before submission; explain why only when not obvious; consistent required/optional treatment. Validation says what needs attention and how to fix it without blame, sits near the field, and is announced accessibly.
- **Errors/permissions:** answer what failed; why (when known and useful); how to recover or what alternative remains. No internal codes as the main message; no promised cause or fix the system can't know. Privacy, payment, deletion, access loss, blocked work: serious tone, warmth yes, jokes no.
- **Loading/empty/success:** loading names the real operation and an honest expectation; show determinate progress when available, never invent it. Empty states distinguish first use, no results, filters, permissions, failure, and give the next action. Success confirms the outcome, mentions a next consequence only if it changes what to do; routine success is brief.
- **Help text:** answers an implicit question, doesn't restate the control; progressive disclosure for rare detail; link text makes sense out of context; icon-only controls get accessible names.

## Voice, accessibility, localization

Voice stays consistent, tone adapts; plain language without flattening terms the audience knows.
- Complete translatable messages, not concatenated fragments; structured variables and numbers so translators can reorder; allow expansion.
- Alt text conveys the image's information (empty alt for decoration); screen-reader names match visible labels and outcomes.
- Never let punctuation, color, or icons alone carry the message.
- Keep a short glossary when inconsistency spans the product; no variation for literary effect.

## Verify

In context: comprehension without hidden product knowledge; actionability at errors, empty states, decisions; factual accuracy and terminology; scanability at target widths and 200% zoom; long names, localization expansion, pluralization, dynamic values; accessible names and announced state changes; tone fit to consequence. Final copy is as short as it can be without losing meaning or recovery.

When the language reads cleanly, hand off to `/skill:impeccable polish` for the final pass.

<!-- Condensed by Xiegent. -->
