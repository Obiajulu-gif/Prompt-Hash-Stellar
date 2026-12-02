/**
 * Shared notification type enum mirroring the server-side NotificationType.
 * Kept in one place so the hook and component stay in sync with the API.
 */
export type NotificationType =
  | "prompt_update"
  | "purchase_receipt"
  | "security_alert"
  | "account_lifecycle"
  | "entitlement_update"
  | "support_access_notice";

/** Human-readable label for each notification type used in the UI. */
export const NOTIFICATION_TYPE_LABELS: Record<NotificationType, string> = {
  prompt_update: "Prompt Update",
  purchase_receipt: "Purchase Receipt",
  security_alert: "Security Alert",
  account_lifecycle: "Account Lifecycle",
  entitlement_update: "Entitlement Update",
  support_access_notice: "Support Access Notice",
};
