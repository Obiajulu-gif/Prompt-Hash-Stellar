/**
 * Keyboard navigation and async-status accessibility regression tests (#1360).
 *
 * Verifies end-to-end keyboard operability, focus stability, and ARIA live-region
 * announcements across shipped UI components:
 *   - DegradedDependencyBanner (degraded/unavailable alert, keyboard retry, dismiss)
 *   - AccessibleModal + AccessibleButton + LiveRegion (keyboard Tab/Shift+Tab/Escape,
 *     async pending/success/error announcements, focus restoration)
 *   - UnlockErrorBanner (assertive authorization error announcement without futile retry)
 *
 * Covers normal, failure, retry, and authorization paths.
 */

import { useState } from "react";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { DegradedDependencyBanner } from "@/components/DegradedDependencyBanner";
import { UnlockErrorBanner } from "@/components/UnlockErrorBanner";
import { AccessibleModal } from "@/components/accessibility/AccessibleModal";
import { AccessibleButton } from "@/components/accessibility/AccessibleButton";
import { LiveRegion, useLiveRegion } from "@/components/accessibility/LiveRegion";
import { fallbackManager } from "@/lib/observability/degradedServiceFallback";
import { installLayoutShim, tabStops } from "./helpers";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

let restoreLayout: () => void;
beforeEach(() => {
  restoreLayout = installLayoutShim();
  fallbackManager.reset();
  vi.restoreAllMocks();
});

afterEach(() => {
  restoreLayout();
  vi.restoreAllMocks();
});

// ─── DegradedDependencyBanner keyboard & async-status ────────────────────────

describe("DegradedDependencyBanner keyboard and async-status accessibility (#1360)", () => {
  it("normal & failure path: exposes atomic polite alert, keyboard tab order, and hides decorative icons", async () => {
    const user = userEvent.setup();
    fallbackManager.setServiceStatus("stellar_rpc", "degraded");

    const { container } = render(
      <MemoryRouter>
        <DegradedDependencyBanner />
      </MemoryRouter>,
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveAttribute("aria-live", "polite");
    expect(alert).toHaveAttribute("aria-atomic", "true");

    for (const svg of container.querySelectorAll("svg")) {
      expect(svg).toHaveAttribute("aria-hidden", "true");
    }

    const stops = tabStops(alert);
    expect(stops).toHaveLength(3); // Status link, Retry button, Dismiss button

    await user.tab();
    expect(screen.getByRole("link", { name: /status/i })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: /retry/i })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: /dismiss dependency warning/i })).toHaveFocus();
  });

  it("retry path: keyboard Enter triggers async probe, marks button busy, and clears banner on recovery", async () => {
    const user = userEvent.setup();
    fallbackManager.setServiceStatus("stellar_rpc", "unavailable");

    let resolveFetch!: (res: Response) => void;
    vi.spyOn(global, "fetch").mockImplementationOnce(
      () => new Promise<Response>((resolve) => (resolveFetch = resolve)),
    );

    render(
      <MemoryRouter>
        <DegradedDependencyBanner />
      </MemoryRouter>,
    );

    const retryBtn = screen.getByRole("button", { name: /retry/i });
    expect(retryBtn).toHaveAttribute("type", "button");
    expect(retryBtn).toHaveAttribute("aria-busy", "false");

    retryBtn.focus();
    await user.keyboard("{Enter}");

    expect(retryBtn).toBeDisabled();
    expect(retryBtn).toHaveAttribute("aria-busy", "true");

    await act(async () => {
      resolveFetch({
        ok: true,
        json: async () => ({
          status: "up",
          services: [{ name: "Stellar RPC", status: "up" }],
        }),
      } as Response);
    });

    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });

  it("keyboard dismiss via Space hides the banner cleanly", async () => {
    const user = userEvent.setup();
    fallbackManager.setServiceStatus("ipfs", "degraded");

    render(
      <MemoryRouter>
        <DegradedDependencyBanner />
      </MemoryRouter>,
    );

    const dismiss = screen.getByRole("button", { name: /dismiss dependency warning/i });
    expect(dismiss).toHaveAttribute("type", "button");
    dismiss.focus();
    await user.keyboard(" ");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

// ─── Keyboard-driven async workflow with LiveRegion & AccessibleModal ────────

function AsyncActionWorkflow({
  onRun,
}: {
  onRun: () => Promise<{ authorized?: boolean }>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [authDenied, setAuthDenied] = useState(false);
  const [transientError, setTransientError] = useState(false);
  const { message, priority, announce, clear } = useLiveRegion();

  async function execute() {
    setBusy(true);
    setTransientError(false);
    setAuthDenied(false);
    announce("Submitting request...", "polite");
    try {
      const result = await onRun();
      if (result.authorized === false) {
        setAuthDenied(true);
        announce("Authorization denied.", "assertive");
        return;
      }
      announce("Request completed.", "polite");
      setOpen(false);
    } catch {
      setTransientError(true);
      announce("Request failed. Retry available.", "assertive");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Launch action
      </button>
      <AccessibleModal isOpen={open} onClose={() => setOpen(false)} title="Confirm action">
        {transientError && (
          <UnlockErrorBanner
            error={{ code: "TEMPORARY_FAILURE", message: "Network timeout" }}
            onRetry={execute}
          />
        )}
        {authDenied && (
          <UnlockErrorBanner
            error={{ code: "UNAUTHORIZED", message: "Wallet signature missing" }}
            onRetry={execute}
          />
        )}
        <AccessibleButton isLoading={busy} loadingLabel="Processing..." onClick={execute}>
          Confirm
        </AccessibleButton>
      </AccessibleModal>
      <LiveRegion message={message} priority={priority} onClear={clear} delay={10_000} />
    </div>
  );
}

describe("Keyboard-driven async status & authorization flows (#1360)", () => {
  it("normal path: keyboard opens modal, announces pending -> completed, and restores focus to trigger", async () => {
    const user = userEvent.setup();
    let resolveRun!: () => void;
    const onRun = vi.fn(
      () => new Promise<{ authorized?: boolean }>((r) => (resolveRun = () => r({ authorized: true }))),
    );

    render(<AsyncActionWorkflow onRun={onRun} />);

    const trigger = screen.getByRole("button", { name: "Launch action" });
    await user.tab();
    expect(trigger).toHaveFocus();
    await user.keyboard("{Enter}");

    const dialog = screen.getByRole("dialog", { name: "Confirm action" });
    expect(dialog).toHaveAttribute("aria-modal", "true");

    const confirmBtn = within(dialog).getByRole("button", { name: "Confirm" });
    confirmBtn.focus();
    await user.keyboard("{Enter}");

    expect(screen.getByRole("status")).toHaveTextContent("Submitting request...");
    expect(within(dialog).getByRole("button", { name: "Processing..." })).toHaveAttribute(
      "aria-busy",
      "true",
    );

    await act(async () => resolveRun());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("status")).toHaveTextContent("Request completed.");
    expect(trigger).toHaveFocus();
  });

  it("failure & retry path: announces failure assertively, allows keyboard retry, and succeeds", async () => {
    const user = userEvent.setup();
    const onRun = vi
      .fn<() => Promise<{ authorized?: boolean }>>()
      .mockRejectedValueOnce(new Error("rpc down"))
      .mockResolvedValueOnce({ authorized: true });

    render(<AsyncActionWorkflow onRun={onRun} />);

    await user.click(screen.getByRole("button", { name: "Launch action" }));
    const confirmBtn = screen.getByRole("button", { name: "Confirm" });
    confirmBtn.focus();
    await user.keyboard("{Enter}");

    const retryBtn = await screen.findByRole("button", { name: "Retry" });
    expect(screen.getAllByRole("alert").length).toBeGreaterThanOrEqual(2);

    retryBtn.focus();
    await user.keyboard("{Enter}");

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onRun).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("status")).toHaveTextContent("Request completed.");
  });

  it("authorization path: announces access denied assertively without a futile retry button and closes cleanly via Escape", async () => {
    const user = userEvent.setup();
    const onRun = vi.fn().mockResolvedValue({ authorized: false });

    render(<AsyncActionWorkflow onRun={onRun} />);

    const trigger = screen.getByRole("button", { name: "Launch action" });
    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "Confirm" }));

    const dialog = screen.getByRole("dialog", { name: "Confirm action" });
    const inlineAlert = await within(dialog).findByRole("alert");
    expect(inlineAlert).toHaveTextContent(/access denied/i);
    expect(within(inlineAlert).queryByRole("button", { name: /retry/i })).toBeNull();

    // Escape closes the modal and returns focus to the launcher
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).toHaveFocus();
  });
});
