import { Types } from "mongoose";
import { Client } from "../../models/Client";
import { Offre } from "../../models/Offre";
import { Order } from "../../models/Order";
import { Vendeur } from "../../models/Vendeur";
import { LinkedEntity } from "../../models/Reclamation";
import { parsePrivateAttachment } from "../../utils/privateAttachment";

type ValidationFailure = { error: string; status: 400 | 403 | 404 | 503 };
type ValidationSuccess<T> = { value: T };

export async function validateLinkedEntities(
  input: unknown,
  userId: string,
  isAdmin: boolean,
): Promise<ValidationSuccess<LinkedEntity[]> | ValidationFailure> {
  if (input === undefined || input === null) return { value: [] };
  if (!Array.isArray(input) || input.length > 4) {
    return { error: "Les références liées sont invalides.", status: 400 };
  }

  const seen = new Set<string>();
  const value: LinkedEntity[] = [];
  let relatedOrder: { clientId?: string; vendeurId: string; offerId: string } | null = null;
  let relatedOffer: { vendeurId: unknown } | null = null;
  for (const item of input) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { error: "Une référence liée est invalide.", status: 400 };
    }
    const { type, id } = item as { type?: unknown; id?: unknown };
    if (!(["order", "offer", "vendeur", "client"] as unknown[]).includes(type) ||
        typeof id !== "string" || !Types.ObjectId.isValid(id)) {
      return { error: "Une référence liée est invalide.", status: 400 };
    }
    if (seen.has(type as string)) return { error: "Une référence liée est dupliquée.", status: 400 };
    seen.add(type as string);

    if (type === "order") {
      const order = await Order.findById(id).select("clientId vendeurId offerId").lean();
      if (!order) return { error: "La commande liée est introuvable.", status: 404 };
      if (!isAdmin && String(order.clientId ?? "") !== userId && String(order.vendeurId) !== userId) {
        return { error: "La commande liée ne vous appartient pas.", status: 403 };
      }
      relatedOrder = order;
    } else if (type === "offer") {
      relatedOffer = await Offre.findById(id).select("vendeurId").lean();
      if (!relatedOffer) return { error: "L’offre liée est introuvable.", status: 404 };
    } else if (type === "vendeur" && !(await Vendeur.exists({ _id: id }))) {
      return { error: "Le vendeur lié est introuvable.", status: 404 };
    } else if (type === "client" && !(await Client.exists({ _id: id }))) {
      return { error: "Le client lié est introuvable.", status: 404 };
    }

    value.push({ type: type as LinkedEntity["type"], id });
  }
  const linkedId = (type: LinkedEntity["type"]) => value.find(item => item.type === type)?.id;
  if (relatedOrder && ((linkedId("offer") && linkedId("offer") !== String(relatedOrder.offerId)) ||
      (linkedId("vendeur") && linkedId("vendeur") !== String(relatedOrder.vendeurId)) ||
      (linkedId("client") && linkedId("client") !== String(relatedOrder.clientId)))) {
    return { error: "Les références ne correspondent pas à la commande liée.", status: 400 };
  }
  if (relatedOffer && linkedId("vendeur") && linkedId("vendeur") !== String(relatedOffer.vendeurId)) {
    return { error: "L’offre ne correspond pas au vendeur lié.", status: 400 };
  }
  if (!isAdmin && linkedId("client") && linkedId("client") !== userId &&
      (!relatedOrder || linkedId("client") !== String(relatedOrder.clientId))) {
    return { error: "Le client lié ne vous est pas accessible.", status: 403 };
  }
  return { value };
}

export function validateReclamationAttachments(
  input: unknown,
  userId: string,
  previous: string[] = [],
): ValidationSuccess<string[]> | ValidationFailure {
  if (input === undefined || input === null) return { value: previous };
  if (!Array.isArray(input) || input.length > 10 || input.some(item => typeof item !== "string" || item.length > 2048)) {
    return { error: "Les pièces jointes sont invalides.", status: 400 };
  }

  const previousSet = new Set(previous);
  if (input.length === 0) return { value: [] };
  for (const value of input as string[]) {
    if (previousSet.has(value)) continue;
    const privateAttachment = parsePrivateAttachment(value);
    if (privateAttachment) {
      if (privateAttachment.kind !== "reclamations") return { error: "Type de pièce invalide.", status: 400 };
      if (privateAttachment.ownerId !== userId) return { error: "Une pièce jointe appartient à un autre utilisateur.", status: 403 };
      continue;
    }
    // Existing public links remain readable. New complaint attachments must be private.
    // Check ownership of legacy URLs before rejecting them to preserve the access boundary.
    let expectedOrigin: string;
    try {
      if (!process.env.SUPABASE_URL) throw new Error("missing storage URL");
      expectedOrigin = new URL(process.env.SUPABASE_URL).origin;
    } catch {
      return { error: "Le stockage des pièces jointes est indisponible.", status: 503 };
    }
    let attachment: URL;
    try {
      attachment = new URL(value);
    } catch {
      return { error: "Une pièce jointe ne correspond pas à un fichier Cabunets autorisé.", status: 400 };
    }
    if (attachment.origin !== expectedOrigin || attachment.search || attachment.hash) {
      return { error: "Une pièce jointe ne correspond pas à un fichier Cabunets autorisé.", status: 400 };
    }

    const storagePrefix = "/storage/v1/object/public/uploads/users/";
    if (!attachment.pathname.startsWith(storagePrefix)) {
      return { error: "Une pièce jointe ne correspond pas à un fichier Cabunets autorisé.", status: 400 };
    }
    const [ownerId, ...fileParts] = attachment.pathname.slice(storagePrefix.length).split("/");
    if (!ownerId || fileParts.length === 0 || !/^[a-f\d]{24}$/i.test(ownerId) ||
        fileParts.some(part => !/^[a-zA-Z0-9_.-]+$/.test(part) || part === "." || part === "..")) {
      return { error: "Une pièce jointe ne correspond pas à un fichier Cabunets autorisé.", status: 400 };
    }
    if (ownerId !== userId) {
      return { error: "Une pièce jointe appartient à un autre utilisateur.", status: 403 };
    }
    return { error: "Les nouvelles pièces jointes doivent utiliser le stockage privé.", status: 400 };
  }
  return { value: input as string[] };
}
