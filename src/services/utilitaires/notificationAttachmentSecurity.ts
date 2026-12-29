import { parsePrivateAttachment } from "../../utils/privateAttachment";

export function validNotificationAttachments(input: unknown, type: unknown, actorId: string, previous: string[] = []): boolean {
  if (input === undefined) return true;
  if (!Array.isArray(input) || input.length > 10 || input.some(value => typeof value !== "string" || value.length > 2048)) return false;
  const existing = new Set(previous);
  return input.every((value: string) => {
    const ref = parsePrivateAttachment(value);
    if (ref) return type !== "general" && ref.kind === "notifications" && (ref.ownerId === actorId || existing.has(value));
    if (value.startsWith("cabunets-private:")) return false;
    return existing.has(value) || type === "general";
  });
}
