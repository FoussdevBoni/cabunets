import { createContext } from "react";
import type { User } from "../utils/database";

interface AuthContextType {
  user: User | null;
  loading: boolean;
  error: Error | null;
  refreshUser: () => Promise<void>;
  logout: () => void;
  updateUser: (user: User) => Promise<void>;
  setUser: (user: User | null) => void;
}

export const AuthContext = createContext<AuthContextType>({
  user: null,
  loading: true,
  error: null,
  refreshUser: async () => {},
  logout: () => {},
  updateUser: async () => {},
  setUser: () => {},
});
