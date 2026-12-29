import { getErrorDetails } from "../../utils/errorDetails";
import { useEffect, useState, useCallback } from 'react';
import useUsers from './useUsers';
import { userService } from '../../services/userService';
import { User } from '../../utils/database';

interface Props {
    userId: string
}


const useUser = ({ userId }: Props) => {
    const {updateItem: updateUser} = useUsers({})
    const [user, setUser] = useState<User | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);

    const getUser = useCallback(async () => {
        setLoading(true);
        try {
            const userData = await userService.getById(userId, localStorage.getItem("token") ?? undefined);
            setUser(userData);
            setError(null);
        } catch (err: unknown) {
          const requestErrorDetails = getErrorDetails(err);
            setError(requestErrorDetails.message || 'Erreur lors du chargement');
        } finally {
            setLoading(false);
        }
    }, [userId]);

    useEffect(() => {
        if (userId) getUser();
    }, [userId, getUser]);

    return { user, userError: error, userLoading: loading, getUser , updateUser };
};

export { useUser };
