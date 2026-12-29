import { createHash, createHmac, randomUUID } from "crypto";
import { Request } from "express";

export const testCabupaySecret = "test-only-cabupay-callback-secret-32";
export function captureCabupayBody(req: Request, _res: unknown, body: Buffer) {
  (req as Request & { rawCabupayBody?: Buffer }).rawCabupayBody = Buffer.from(body);
}
export function signedCabupayHeaders(path: string, body: unknown) {
  // Simulate a signed CP02 final notification for existing regression fixtures.
  const event = body as any;
  event.resolution ??= "provider_final";
  event.providerStatus = event.status;
  if (path.includes("/retraits/")) {
    event.operation = "payout"; event.applicationId = "CABUNETS";
    event.eventId = createHash("sha256").update(`cabupay:payout:${event.payoutId}:final`).digest("hex");
    event.amountSource = "pawapay_status_matched";
    event.providerAmount = event.amount; event.providerCurrency = event.currency;
  }
  if (path.includes("/payments/")) { event.amount ??= "100"; event.currency ??= "CDF"; }
  const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomUUID();
  const signature = "v1=" + createHmac("sha256", testCabupaySecret)
    .update(`POST\n${path}\n${timestamp}\n${nonce}\n`).update(JSON.stringify(body)).digest("hex");
  return { "x-cabupay-timestamp": timestamp, "x-cabupay-nonce": nonce, "x-cabupay-signature": signature };
}
