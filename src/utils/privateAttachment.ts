const PRIVATE_PREFIX = "cabunets-private:";
const PRIVATE_PATH = /^(reclamations|notifications|financial-evidence)\/([a-f\d]{24})\/([a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}\.(?:jpg|jpeg|png|gif|webp|pdf))$/i;
export type PrivateAttachmentKind = "reclamations" | "notifications" | "financial-evidence";

export function parsePrivateAttachment(reference: unknown): { kind: PrivateAttachmentKind; ownerId: string; path: string } | null {
  if (typeof reference !== "string" || !reference.startsWith(PRIVATE_PREFIX)) return null;
  const path = reference.slice(PRIVATE_PREFIX.length);
  const match = PRIVATE_PATH.exec(path);
  return match ? { kind: match[1].toLowerCase() as PrivateAttachmentKind, ownerId: match[2], path } : null;
}

export function privateAttachmentReference(path: string): string {
  const reference = PRIVATE_PREFIX + path;
  if (!parsePrivateAttachment(reference)) throw new Error("Invalid private attachment path");
  return reference;
}
