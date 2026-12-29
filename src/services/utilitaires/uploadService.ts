// services/uploadService.ts
import { supabase } from "../../config/supabase";
import { Readable } from "stream";
import { randomUUID } from "crypto";
import { validateFileContent } from "../../utils/uploadValidation";
import { UploadNotStarted } from "./uploadBudget";
import { publicUploadTarget } from "./uploadTargets";

interface UploadOptions {
  bucket?: string;
  path?: string;
  file: Express.Multer.File;
  uploadId?: string;
  onProgress?: (progress: { loaded: number; total: number; percent: number }) => void;
}

interface UploadMultipleOptions {
  bucket?: string;
  path?: string;
  files: Express.Multer.File[];
  onProgress?: (progress: { current: number; total: number; percent: number }) => void;
}

class UploadService {
  private readonly DEFAULT_BUCKET = "uploads";
  private readonly MAX_FILE_SIZE = 10 * 1024 * 1024;

  async upload({ bucket = this.DEFAULT_BUCKET, path = "general", file, onProgress, uploadId = randomUUID() }: UploadOptions): Promise<string> {
    const mimeType = validateFileContent(file.buffer, file.originalname, file.mimetype);
    if (!mimeType) throw new Error("Le type ou le contenu du fichier n'est pas autorisé.");

    if (file.size > this.MAX_FILE_SIZE) {
      throw new Error(`Fichier trop volumineux: max ${this.MAX_FILE_SIZE / 1024 / 1024}MB`);
    }

    try { await this.ensureBucket(bucket); } catch { throw new UploadNotStarted("Public storage unavailable"); }
    if (!/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(uploadId)) throw new UploadNotStarted();
    const filePath = publicUploadTarget(bucket, path, file.originalname, uploadId).path;

    // Upload avec progression
    const uploadPromise = supabase.storage
      .from(bucket)
      .upload(filePath, file.buffer, {
        cacheControl: "3600",
        contentType: mimeType,
        upsert: true
      });

    // Simuler la progression (car Supabase ne supporte pas nativement le progress)
    if (onProgress) {
      this.simulateProgress(file.size, onProgress);
    }

    const { error } = await uploadPromise;

    if (error) {
      console.error("[Supabase Storage] upload request failed", { errorType: error.name ?? "StorageError" });
      throw new Error("Le stockage des fichiers est indisponible.");
    }

    const { data } = supabase.storage.from(bucket).getPublicUrl(filePath);
    return data.publicUrl;
  }

  // Upload multiple avec progression
  async uploadMultiple({ bucket = this.DEFAULT_BUCKET, path = "general", files, onProgress }: UploadMultipleOptions): Promise<string[]> {
    const results: string[] = [];
    const total = files.length;

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      
      const url = await this.upload({
        bucket,
        path: path || `users/${file.fieldname}`,
        file,
        onProgress: (progress) => {
          if (onProgress) {
            const current = i + (progress.loaded / progress.total);
            onProgress({
              current: Math.min(current, i + 1),
              total,
              percent: Math.min((current / total) * 100, 100)
            });
          }
        }
      });
      
      results.push(url);
      
      // Mise à jour de la progression globale
      if (onProgress) {
        onProgress({
          current: i + 1,
          total,
          percent: ((i + 1) / total) * 100
        });
      }
    }

    return results;
  }

  // Simuler la progression (car Supabase ne donne pas de progress)
  private simulateProgress(fileSize: number, onProgress: (progress: { loaded: number; total: number; percent: number }) => void): void {
    let loaded = 0;
    const total = fileSize;
    const interval = setInterval(() => {
      loaded += Math.random() * (total * 0.1); // Augmente de 10% max
      if (loaded >= total) {
        loaded = total;
        clearInterval(interval);
      }
      onProgress({
        loaded: Math.min(loaded, total),
        total,
        percent: Math.min((loaded / total) * 100, 100)
      });
    }, 100);
  }

  async delete(bucket: string, path: string): Promise<void> {
    const { error } = await supabase.storage.from(bucket).remove([path]);
    if (error) console.error("[Supabase Storage] delete request failed", { errorType: error.name ?? "StorageError" });
  }

  private async ensureBucket(bucketName: string): Promise<void> {
    const { data: buckets } = await supabase.storage.listBuckets();
    const exists = buckets?.some(b => b.name === bucketName);
    
    if (!exists) throw new Error("Le stockage public est indisponible.");
  }

}

export const uploadService = new UploadService();
