import { randomUUID } from "crypto";
import { supabase } from "../../config/supabase";
import { privateAttachmentReference, PrivateAttachmentKind } from "../../utils/privateAttachment";
import { validateFileContent } from "../../utils/uploadValidation";
import { UploadNotStarted } from "./uploadBudget";
import { privateUploadTarget } from "./uploadTargets";

const SIGNED_URL_SECONDS = 120;

async function privateBucket(): Promise<string> {
  const bucket = process.env.SUPABASE_PRIVATE_BUCKET?.trim();
  if (!bucket || bucket === "uploads" || !/^[a-zA-Z0-9_-]+$/.test(bucket)) throw new Error("Private storage unavailable");
  const { data, error } = await supabase.storage.getBucket(bucket);
  if (error || !data || data.public !== false) throw new Error("Private storage unavailable");
  return bucket;
}

export const privateAttachmentService = {
  async upload(ownerId: string, file: Express.Multer.File, kind: PrivateAttachmentKind = "reclamations", uploadId: string = randomUUID()): Promise<string> {
    const mime = validateFileContent(file.buffer, file.originalname, file.mimetype);
    if (!/^[a-f\d]{24}$/i.test(ownerId) || !mime) {
      throw new Error("Invalid attachment");
    }
    let bucket: string;
    try { bucket = await privateBucket(); } catch { throw new UploadNotStarted("Private storage unavailable"); }
    const objectPath = privateUploadTarget(ownerId, kind, file.originalname, uploadId).path;
    if (!/^([a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12})$/i.test(uploadId)) throw new UploadNotStarted();
    const { error } = await supabase.storage.from(bucket).upload(objectPath, file.buffer, {
      contentType: mime, upsert: false, cacheControl: "0",
    });
    if (error) throw new Error("Private storage unavailable");
    return privateAttachmentReference(objectPath);
  },
  async signedUrl(objectPath: string): Promise<string> {
    const bucket = await privateBucket();
    const { data, error } = await supabase.storage.from(bucket).createSignedUrl(objectPath, SIGNED_URL_SECONDS);
    if (error || !data?.signedUrl) throw new Error("Private storage unavailable");
    return data.signedUrl;
  },
};
