import axios from "axios";
import { API_URL } from "../utils/api";

export interface QueryFilters { day?: boolean; week?: boolean; month?: boolean; year?: boolean; [key: string]: unknown; }

export const dataService = <T extends { id?: string }>(endpoint: string) => ({
  async create(data: Partial<T>, token?: string): Promise<T & { id: string }> {
    try {
      const res = await axios.post(`${API_URL}/${endpoint}`, data, {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });
      const doc = res.data;
      return { ...doc, id: doc._id }; // transforme _id en id
    } catch (err) {
      console.error(`Erreur création dans ${endpoint} :`);
      throw err;
    }
  },

  async getById(id: string | number, token?: string): Promise<(T & { id: string }) | null> {
    try {
      const res = await axios.get(`${API_URL}/${endpoint}/${id}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });
      const doc = res.data;
      return { ...doc, id: doc._id };
    } catch {
      console.error(`Erreur getById dans ${endpoint} (${id}) :`);
      return null;
    }
  },

  async getAll(filters: QueryFilters = {}, token?: string): Promise<(T & { id: string })[]> {
    try {
      const res = await axios.get(`${API_URL}/${endpoint}`, {
        params: filters,
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });
      const docs: (T & { _id: string })[] = res.data;
      return docs.map((doc) => ({ ...doc, id: doc._id })); // map pour transformer _id en id
    } catch {
      console.error(`Erreur getAll dans ${endpoint} :`);
      return [];
    }
  },

  async update(id: string | number, updatedData: Partial<T>, token?: string): Promise<T & { id: string }> {
    try {
      const res = await axios.put(`${API_URL}/${endpoint}/${id}`, updatedData, {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });
      const doc = res.data;
      return { ...doc, id: doc._id };
    } catch (err) {
      console.error(`Erreur update dans ${endpoint} (${id}) :`);
      throw err;
    }
  },

  async updateMany(items: T[], newData: Partial<T>, token?: string): Promise<(T & { id: string })[]> {
    try {
      const updated = await Promise.all(
        items.map((item) => { const id = item.id ?? (item as T & { _id?: string })._id; if (!id) throw new Error("ID manquant pour update"); return this.update(id, newData, token); })
      );
      return updated;
    } catch (err) {
      console.error(`Erreur updateMany dans ${endpoint} :`);
      throw err;
    }
  },

  async delete(id: string | number, token?: string): Promise<boolean> {
    try {
      await axios.delete(`${API_URL}/${endpoint}/${id}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });
      return true;
    } catch (err) {
      console.error(`Erreur delete dans ${endpoint} (${id}) :`);
      throw err;
    }
  },
});
