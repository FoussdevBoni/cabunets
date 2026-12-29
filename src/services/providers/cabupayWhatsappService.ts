import { cabupayAuthHeaders, cabupayBaseUrl } from "../../utils/cabupayAuth";
import axios from 'axios';

export interface OrderNotificationData {
  orderId?: string;
  vendeurName: string;
  vendeurPhone: string;
  orderRef: string;
  network: string;
  units: number | string;
  price: number | string;
  currency: string;
  customerPhone: string;
}

export interface AnnonceData {
  whatsappNumber: string;
  body: string;
  title: string
}

export class CabupayWhatsappService {
  /**
   * Notifie le vendeur par WhatsApp lorsqu'une nouvelle commande est validée.
   */
  async notifyNewOrder(data: OrderNotificationData): Promise<boolean> {
    try {
      const payload = {
        to: data.vendeurPhone,
        templateName: 'nouvelle_commande_cabunets',
        headerVariables: {
          order_ref: data.orderRef,
        },
        bodyVariables: {
          vendeur_name: data.vendeurName,
          network: data.network,
          units: data.units,
          price: data.price,
          currency: data.currency,
          phone_number: data.customerPhone,
        },
        languageCode: 'fr',
      };

      const response = await axios.post(
        `${cabupayBaseUrl(process.env.CABUPAY_WHATSAPP_API_URL || process.env.CABUPAY_URL)}/whatsapp/send`,
        payload,
        {
          headers: {
          ...cabupayAuthHeaders(),
            'Content-Type': 'application/json',
            ...(data.orderId ? { 'Idempotency-Key': 'cabunets-order-' + data.orderId } : {}),
          },
          maxRedirects: 0,
        timeout: 10000,
        }
      );

      if (response.data?.success === true) {
        console.log("[WhatsApp] Notification acceptée par le fournisseur.");
        return true;
      }

      console.warn("[WhatsApp] Réponse fournisseur inattendue.");
      if (response.data?.success === false) return false;
      throw new Error("Résultat WhatsApp indéterminé");
    } catch {
      console.error("[WhatsApp] Envoi indisponible.");
      throw new Error("Résultat WhatsApp indéterminé");
    }
  }

  async notifyAnnonce(data: AnnonceData): Promise<boolean> {
    try {
      const payload = {
        to: data.whatsappNumber,
        templateName: 'notification_cabunets',
        headerVariables: {
          title: data.title,
        },
        bodyVariables: {
          body: data.body
        },
        languageCode: 'en',
      };

      const response = await axios.post(
        `${cabupayBaseUrl(process.env.CABUPAY_WHATSAPP_API_URL || process.env.CABUPAY_URL)}/whatsapp/send`,
        payload,
        {
          headers: {
          ...cabupayAuthHeaders(),
            'Content-Type': 'application/json',
          },
          maxRedirects: 0,
        timeout: 10000,
        }
      );

      if (response.data?.success) {
        console.log("[WhatsApp] Notification acceptée par le fournisseur.");
        return true;
      }

      console.warn("[WhatsApp] Réponse fournisseur inattendue.");
      return false;
    } catch {
      console.error("[WhatsApp] Envoi indisponible.");
      throw new Error("Résultat WhatsApp indéterminé");
    }
  }


}

export const cabupayWhatsappService = new CabupayWhatsappService();
