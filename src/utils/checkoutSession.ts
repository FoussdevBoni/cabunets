export const CHECKOUT_DRAFT_KEY = "cabunets.checkout.v1";
const ORDER_TRACKING_PREFIX = "cabunets.order-tracking.v1.";
export type CheckoutDraft = {
  offerId: string | null;
  form: { rechargePhone: string; paymentPhone: string; correspondent: string };
  currency: "CDF" | "USD";
  attempt?: { key: string; signature?: string; uncertain?: boolean };
  sessionNeeded?: boolean;
  guest?: boolean;
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function readSessionValue(key: string): { ok: true; value: string | null } | { ok: false } {
  try { return { ok: true, value: sessionStorage.getItem(key) }; }
  catch { return { ok: false }; }
}
export function writeSessionValue(key: string, value: string): boolean {
  try { sessionStorage.setItem(key, value); return true; }
  catch { return false; }
}
export function removeSessionValue(key: string): boolean {
  try { sessionStorage.removeItem(key); return true; }
  catch { return false; }
}

export function readCheckoutDraft(offerId: string | null): CheckoutDraft | null {
  const stored = readSessionValue(CHECKOUT_DRAFT_KEY);
  if (!stored.ok || !stored.value) return null;
  try {
    const value: unknown = JSON.parse(stored.value);
    if (!isRecord(value) || value.offerId !== offerId || !isRecord(value.form)) return null;
    const { rechargePhone, paymentPhone, correspondent } = value.form;
    if (typeof rechargePhone !== "string" || typeof paymentPhone !== "string" ||
        typeof correspondent !== "string" || (value.currency !== "CDF" && value.currency !== "USD")) return null;
    const attempt = value.attempt;
    if (attempt !== undefined && (!isRecord(attempt) || typeof attempt.key !== "string" ||
        (attempt.signature !== undefined && typeof attempt.signature !== "string") ||
        (attempt.uncertain !== undefined && typeof attempt.uncertain !== "boolean"))) return null;
    return { offerId, form: { rechargePhone, paymentPhone, correspondent }, currency: value.currency,
      attempt: attempt as CheckoutDraft["attempt"],
      sessionNeeded: value.sessionNeeded === true, guest: value.guest === true };
  } catch { return null; }
}
export function writeCheckoutDraft(value: CheckoutDraft): boolean {
  try {
    const stored = readSessionValue(CHECKOUT_DRAFT_KEY);
    if (!stored.ok) return false;
    if (stored.value !== null) {
      const previous: unknown = JSON.parse(stored.value);
      if (!isRecord(previous) || (previous.offerId !== null && typeof previous.offerId !== "string")
          || !readCheckoutDraft(previous.offerId)) return false;
      const attempt = previous.attempt;
      if (isRecord(attempt) && attempt.uncertain === true &&
          (previous.offerId !== value.offerId || attempt.key !== value.attempt?.key ||
           (attempt.signature !== undefined && attempt.signature !== value.attempt?.signature))) return false;
    }
    return writeSessionValue(CHECKOUT_DRAFT_KEY, JSON.stringify(value));
  }
  catch { return false; }
}
export function clearCheckoutDraft() { return removeSessionValue(CHECKOUT_DRAFT_KEY); }
export function saveOrderTrackingKey(orderId: string, key: string) {
  return writeSessionValue(ORDER_TRACKING_PREFIX + orderId, key);
}
export function readOrderTrackingKey(orderId: string | null) {
  if (!orderId) return null;
  const stored = readSessionValue(ORDER_TRACKING_PREFIX + orderId);
  return stored.ok ? stored.value : null;
}
export function createCheckoutKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}
export class FinancialAttemptBusyError extends Error {
  constructor() {
    super("Retrouvez l’opération en cours dans l’autre onglet avant de réessayer.");
    this.name = "FinancialAttemptBusyError";
  }
}
// Les verrous sont partagés par origine. Le serveur conserve la garantie d'idempotence.
export async function withFinancialAttempt<T>(scope: string, key: string, send: () => Promise<T>): Promise<T> {
  if (typeof navigator === "undefined" || !navigator.locks) return send();
  return navigator.locks.request("cabunets.financial." + scope + "." + key, { ifAvailable: true }, lock => {
    if (!lock) throw new FinancialAttemptBusyError();
    return send();
  });
}
// Une demande vendeur incertaine conserve sa référence jusqu'à une réponse confirmée.
function beginWithdrawal(kind: "seller" | "platform", ownerId: string, signature: string):
  { ok: true; key: string; pending: boolean } | { ok: false; conflict: boolean } {
  const storageKey = "cabunets." + kind + "-withdrawal.v1." + ownerId;
  const stored = readSessionValue(storageKey);
  if (!stored.ok) return { ok: false, conflict: false };
  if (stored.value !== null) {
    try {
      const value: unknown = JSON.parse(stored.value);
      if (!isRecord(value) || typeof value.key !== "string" || !/^[a-f0-9]{48}$/.test(value.key)
          || typeof value.signature !== "string") return { ok: false, conflict: false };
      if (value.signature !== signature) return { ok: false, conflict: true };
      return { ok: true, key: value.key, pending: true };
    } catch { return { ok: false, conflict: false }; }
  }
  const key = createCheckoutKey();
  if (!writeSessionValue(storageKey, JSON.stringify({ key, signature }))) return { ok: false, conflict: false };
  return { ok: true, key, pending: false };
}
function finishWithdrawal(kind: "seller" | "platform", ownerId: string, key: string) {
  const storageKey = "cabunets." + kind + "-withdrawal.v1." + ownerId;
  const stored = readSessionValue(storageKey);
  if (!stored.ok || !stored.value) return false;
  try {
    const value: unknown = JSON.parse(stored.value);
    return isRecord(value) && value.key === key && removeSessionValue(storageKey);
  } catch { return false; }
}
export function beginSellerWithdrawal(ownerId: string, signature: string, actorId?: string) {
  if (actorId) {
    const legacy = readSessionValue("cabunets.seller-withdrawal.v1." + ownerId);
    if (!legacy.ok || legacy.value !== null) return { ok: false, conflict: true } as const;
  }
  return beginWithdrawal("seller", actorId ? actorId + "." + ownerId : ownerId, signature);
}
export function finishSellerWithdrawal(ownerId: string, key: string, actorId?: string) {
  return finishWithdrawal("seller", actorId ? actorId + "." + ownerId : ownerId, key);
}
export function beginPlatformWithdrawal(ownerId: string, signature: string) {
  const legacy = readSessionValue("cabunets.platform-withdrawal-key");
  if (!legacy.ok || legacy.value !== null) return { ok: false, conflict: true } as const;
  return beginWithdrawal("platform", ownerId, signature);
}
export function finishPlatformWithdrawal(ownerId: string, key: string) {
  return finishWithdrawal("platform", ownerId, key);
}
export function apiErrorMessage(error: unknown, fallback: string) {
  if (!isRecord(error) || !isRecord(error.response) || !isRecord(error.response.data)) return fallback;
  const body = error.response.data;
  return (typeof body.message === "string" && body.message) ||
    (typeof body.error === "string" && body.error) || fallback;
}
export function safeCheckoutReturn(value: string | null) {
  return value?.startsWith("/checkout?") && !value.includes("\\") ? value : null;
}
