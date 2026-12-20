# Keyboard & Async-Status Accessibility Testing (#1360)

## Overview
Adds automated regression coverage in `src/test/a11y/regression/keyboardAndAsyncStatus.test.tsx` and tightens keyboard/ARIA semantics in `src/components/DegradedDependencyBanner.tsx`.

## Covered Paths
- **Normal path**: Keyboard-only navigation (`Tab`, `Enter`, `Space`, `Escape`) across `DegradedDependencyBanner`, `AccessibleModal`, `AccessibleButton`, and `LiveRegion`. Verifies polite `role="status"` announcements during async pending -> completed transitions and focus restoration to the invoking trigger.
- **Failure path**: Verifies assertive `role="alert"` + `aria-atomic="true"` announcements on async failure and degraded/unavailable service states, with decorative SVG icons hidden via `aria-hidden="true"`.
- **Retry path**: Verifies keyboard-activated retry sets `aria-busy="true"`, prevents duplicate in-flight submissions, and clears alerts cleanly on recovery.
- **Authorization path**: Verifies non-retryable authorization errors (`UNAUTHORIZED`) announce assertively, omit futile retry buttons, and allow clean `Escape` dismissal returning focus to the trigger.

## Edge Cases & Recovery
- `DegradedDependencyBanner` retry and dismiss buttons explicitly declare `type="button"` so they cannot accidentally submit enclosing forms, and the retry button exposes `aria-busy={retrying}` while probes are in flight.
- Existing `DegradedDependencyBanner.test.tsx` and `src/test/a11y/regression/` contracts remain fully preserved.

## Verification
```bash
corepack yarn test:a11y:regression
corepack yarn test:frontend
```
