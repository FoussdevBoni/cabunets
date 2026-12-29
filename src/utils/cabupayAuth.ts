export function cabupayAuthHeaders(): Record<string, string> {
  const key = process.env.CABUPAY_API_KEY;
  if (!key || !/^[A-Za-z0-9_-]{32,256}$/.test(key)) {
    throw new Error("Cabupay API key not configured.");
  }
  return { Authorization: `Bearer ${key}` };
}
export function cabupayBaseUrl(value = process.env.CABUPAY_URL): string {
  if (!value) throw new Error("Cabupay URL not configured.");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    throw new Error("Invalid Cabupay URL.");
  return value.replace(/\/$/, "");
}

export function cabunetsCallbackUrl(path: string, explicit?: string): string {
  const base = process.env.BASE_URL;
  const value = explicit || (base ? base.replace(/\/$/, "") + path :
    process.env.NODE_ENV === "test" ? "https://example.invalid" + path : "");
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Adresse de retour non configurée."); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    throw new Error("Adresse de retour invalide.");
  return value;
}
