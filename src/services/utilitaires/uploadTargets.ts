import path from "path";
import { UploadTarget } from "./uploadBudget";
import { PrivateAttachmentKind } from "../../utils/privateAttachment";

export function publicUploadTarget(bucket: string, folder: string, filename: string, id: string): UploadTarget {
  const clean = folder.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9/_-]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");
  return { bucket, path: `${clean}/${id}${path.extname(filename).toLowerCase()}` };
}

export function privateUploadTarget(owner: string, kind: PrivateAttachmentKind, filename: string, id: string): UploadTarget {
  return { bucket: process.env.SUPABASE_PRIVATE_BUCKET?.trim() ?? "", path: `${kind}/${owner}/${id}${path.extname(filename).toLowerCase()}` };
}
