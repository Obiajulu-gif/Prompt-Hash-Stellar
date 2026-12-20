/**
 * Accessibility regression: async form error recovery (#1401).
 *
 * DisputeModal (production form) and a minimal harness for the 401/403 path,
 * which DisputeModal's mocked contract call cannot produce:
 *   - normal: a successful submit shows the success status
 *   - failure: focus moves to the alert and the typed note is kept
 *   - retry: "Try again" re-submits the kept note; a failed retry re-focuses
 *   - authorization: 401/403 asks the user to reconnect, not to retry
 */

import { useState } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { classifyAsyncFormError, useAsyncFormRecovery } from "@/hooks/useAsyncFormRecovery";

const config = vi.hoisted(() => ({ promptHashContractId: "", rpcUrl: "" }));
vi.mock("@/lib/stellar/browserConfig", () => ({ browserStellarConfig: config }));
vi.mock("@/hooks/useWallet", () => ({ useWallet: () => ({ signTransaction: vi.fn() }) }));

import { DisputeModal } from "@/components/DisputeModal";

function renderModal() {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DisputeModal isOpen onClose={vi.fn()} promptId="1" buyerWallet="GBUYER" />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  config.promptHashContractId = "";
  config.rpcUrl = "";
});

describe("classifyAsyncFormError (#1401)", () => {
  it("treats 401 and 403 as authorization failures, everything else as retryable", () => {
    expect(classifyAsyncFormError({ status: 401 })).toBe("authorization");
    expect(classifyAsyncFormError({ response: { status: 403 } })).toBe("authorization");
    expect(classifyAsyncFormError({ status: 503 })).toBe("retryable");
    expect(classifyAsyncFormError(new Error("network down"))).toBe("retryable");
  });
});

describe("DisputeModal async error recovery (#1401)", () => {
  it("failure: focuses the alert and keeps the typed note", async () => {
    const user = userEvent.setup();
    renderModal();
    await user.type(screen.getByLabelText(/reason for dispute/i), "Content never decrypted");
    await user.click(screen.getByRole("button", { name: "Open Dispute" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Contract configuration missing");
    expect(alert).toHaveTextContent("Your note was kept");
    await waitFor(() => expect(alert).toHaveFocus());
    expect(screen.getByLabelText(/reason for dispute/i)).toHaveValue("Content never decrypted");
    expect(screen.getByLabelText(/reason for dispute/i)).toHaveAttribute(
      "aria-describedby",
      expect.stringContaining(alert.id),
    );
  });

  it("retry: a failed retry re-focuses the alert; a successful retry shows the status", async () => {
    const user = userEvent.setup();
    renderModal();
    await user.click(screen.getByRole("button", { name: "Open Dispute" }));
    const retry = await screen.findByRole("button", { name: "Try again" });

    await user.click(retry);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveFocus());

    config.promptHashContractId = "CCONTRACT";
    config.rpcUrl = "https://rpc.test";
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Dispute opened successfully")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("normal: a first-time successful submit never shows an alert", async () => {
    config.promptHashContractId = "CCONTRACT";
    config.rpcUrl = "https://rpc.test";
    const user = userEvent.setup();
    renderModal();
    await user.click(screen.getByRole("button", { name: "Open Dispute" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Dispute opened successfully");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

function AuthHarness({ fail }: { fail: () => unknown }) {
  const [error, setError] = useState<unknown>(null);
  const { errorRef, errorKind } = useAsyncFormRecovery(error);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        setError(fail());
      }}
    >
      <input aria-label="Note" defaultValue="kept" />
      {errorKind && (
        <div ref={errorRef} tabIndex={-1} role="alert">
          {errorKind === "authorization" ? "Reconnect your wallet" : "Try again"}
        </div>
      )}
      <button type="submit">Submit</button>
    </form>
  );
}

describe("useAsyncFormRecovery authorization path (#1401)", () => {
  it("asks the user to reconnect on 403 and focuses that message", async () => {
    const user = userEvent.setup();
    render(<AuthHarness fail={() => ({ status: 403 })} />);
    await user.click(screen.getByRole("button", { name: "Submit" }));
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Reconnect your wallet");
    expect(alert).toHaveFocus();
    expect(screen.getByLabelText("Note")).toHaveValue("kept");
  });
});
