import Retrait from "../../models/Retrait";
import { vendeurService } from "./vendeurService";
import { cabupayWhatsappService } from "../providers/cabupayWhatsappService";

// Persist dispatch intent before contacting WhatsApp. An interrupted or ambiguous send requires review.
export async function deliverNextWithdrawalNotice() {
  const now = new Date();
  await Retrait.updateMany({ "businessNotification.state": "sending", "businessNotification.leaseUntil": { $lte: now } },
    { $set: { "businessNotification.state": "review", "businessNotification.reason": "DELIVERY_UNCERTAIN" },
      $unset: { "businessNotification.leaseUntil": "" } });
  const w = await Retrait.findOneAndUpdate({ "businessNotification.state": "pending", "businessNotification.nextAt": { $lte: now } },
    { $set: { "businessNotification.state": "sending", "businessNotification.leaseUntil": new Date(Date.now() + 60000) },
      $inc: { "businessNotification.attempts": 1 } }, { returnDocument: "after", sort: { createdAt: 1 } });
  if (!w) return false;
  let state: "accepted" | "review" = "review", reason = "DELIVERY_UNCERTAIN";
  try {
    const seller = w.vendeurId ? await vendeurService.getVendeurById(String(w.vendeurId)) : null;
    if (!seller?.whatsappNumber) reason = "CONTACT_UNAVAILABLE";
    else {
      const completed = w.status === "COMPLETED";
      const accepted = await cabupayWhatsappService.notifyAnnonce({
        whatsappNumber: seller.whatsappNumber, title: completed ? "Retrait effectué" : "Retrait échoué",
        body: completed ? `Votre retrait de ${w.amount} ${w.currency} a été effectué.`
          : `Votre retrait de ${w.amount} ${w.currency} a définitivement échoué. Contactez le support si nécessaire.`
      });
      if (accepted) { state = "accepted"; reason = "GATEWAY_ACCEPTED"; }
    }
  } catch { /* Delivery may have been accepted remotely. Do not resend automatically. */ }
  await Retrait.updateOne({ _id: w._id, "businessNotification.state": "sending" },
    { $set: { "businessNotification.state": state, "businessNotification.reason": reason },
      $unset: { "businessNotification.leaseUntil": "" } });
  return true;
}

