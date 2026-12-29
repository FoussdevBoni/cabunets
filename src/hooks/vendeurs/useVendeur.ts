import { getErrorDetails } from "../../utils/errorDetails";
import { useEffect, useState, useCallback } from 'react';
import useVendeurs, { vendeursService } from './useVendeurs';
import { Vendeur } from '../../utils/database';
import useToken from "../auth/useToken";

interface Props {
    vendeurId?: string | null
}


const useVendeur = ({ vendeurId }: Props) => {
    const { token } = useToken();
    const {updateItem: updateVendeur} = useVendeurs({})
    const [vendeur, setVendeur] = useState<Vendeur | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);

    const getVendeur = useCallback(async () => {
        if (!vendeurId) return;
        setLoading(true);
        try {
            const vendeurData = await vendeursService.getById(vendeurId, token);
            setVendeur(vendeurData);
            setError(null);
        } catch (err: unknown) {
          const requestErrorDetails = getErrorDetails(err);
            setError(requestErrorDetails.message || 'Erreur lors du chargement');
        } finally {
            setLoading(false);
        }
    }, [vendeurId, token]);

    useEffect(() => {
        if (vendeurId) getVendeur();
    }, [vendeurId, getVendeur]);

    return { vendeur, vendeurError: error, vendeurLoading: loading, getVendeur , updateVendeur };
};

export { useVendeur };
