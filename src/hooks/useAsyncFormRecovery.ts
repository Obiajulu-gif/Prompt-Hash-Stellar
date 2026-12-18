import { useEffect, useRef } from "react";

/**
 * Accessible error recovery for async forms (#1401).
 *
 * While a form submits, its submit button is disabled, so keyboard focus
 * falls back to <body> and a screen-reader user loses their place. When the
 * submission fails this hook moves focus to the error message (which carries
 * role="alert"), so the failure is read out and Tab continues to the form's
 * controls. It also sorts the error: an authorization failure (401/403) will
 * not succeed by retrying as-is, so the form should ask the user to reconnect
 * instead of offering "Try again".
 *
 * The form keeps its input on failure; only success should clear it.
 */

export type AsyncFormErrorKind = "retryable" | "authorization";

export function classifyAsyncFormError(error: unknown): AsyncFormErrorKind {
  const status =
    (error as { status?: unknown })?.status ?? (error as { response?: { status?: unknown } })?.response?.status;
  return status === 401 || status === 403 ? "authorization" : "retryable";
}

export function useAsyncFormRecovery<T extends HTMLElement = HTMLDivElement>(error: unknown) {
  const errorRef = useRef<T>(null);

  useEffect(() => {
    // A new error object means a new failed attempt, including a failed retry.
    if (error) errorRef.current?.focus();
  }, [error]);

  return { errorRef, errorKind: error ? classifyAsyncFormError(error) : null };
}
