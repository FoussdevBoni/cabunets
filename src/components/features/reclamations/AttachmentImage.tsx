import { useEffect, useState } from "react";
import axios from "axios";
import { API_URL } from "../../../utils/api";

export function AttachmentImage({ reference, token, alt, className, onSelect, id }: {
  reference: string;
  token: string;
  alt: string;
  className: string;
  onSelect?: (url: string) => void;
  id?: string;
}) {
  const [resolved, setResolved] = useState<{ reference: string; token: string; url: string } | null>(null);
  const isPrivate = reference.startsWith("cabunets-private:");
  useEffect(() => {
    if (!isPrivate || !token) return;
    const abort = new AbortController();
    axios.get<{ url: string }>(`${API_URL}/upload/private-url`, {
      params: { reference }, headers: { Authorization: `Bearer ${token}` }, signal: abort.signal,
    }).then(({ data }) => {
      if (!abort.signal.aborted) setResolved({ reference, token, url: data.url });
    }).catch(() => { /* Private files remain unavailable on authorization or storage errors. */ });
    return () => abort.abort();
  }, [reference, token, isPrivate]);
  const url = isPrivate
    ? (resolved?.reference === reference && resolved.token === token ? resolved.url : undefined)
    : reference;
  return <img id={id} src={url} alt={alt} className={className} onClick={() => { if (url) onSelect?.(url); }} />;
}
