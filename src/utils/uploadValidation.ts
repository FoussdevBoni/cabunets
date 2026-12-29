import path from "path";

const FILE_FORMATS: Record<string, { mime: string; extensions: string[]; signature: (data: Buffer) => boolean }> = {
  "image/jpeg": { mime: "image/jpeg", extensions: [".jpg", ".jpeg"], signature: data => data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff },
  "image/png": { mime: "image/png", extensions: [".png"], signature: data => data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  "image/webp": { mime: "image/webp", extensions: [".webp"], signature: data => data.length >= 12 && data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP" },
  "image/gif": { mime: "image/gif", extensions: [".gif"], signature: data => data.length >= 6 && ["GIF87a", "GIF89a"].includes(data.toString("ascii", 0, 6)) },
  "application/pdf": { mime: "application/pdf", extensions: [".pdf"], signature: data => data.length >= 5 && data.toString("ascii", 0, 5) === "%PDF-" },
};

export function allowedFileExtensions(mimeType: string): string[] | undefined {
  return FILE_FORMATS[mimeType]?.extensions;
}

export function validateFileContent(data: Buffer, originalName: string, declaredMime?: string): string | null {
  if (!Buffer.isBuffer(data) || data.length === 0 || typeof originalName !== "string" ||
      originalName.length > 180 || /[\\/\x00-\x1f\x7f]/.test(originalName) ||
      !/^[^.]+\.[a-zA-Z0-9]+$/.test(originalName)) return null;
  const extension = path.extname(originalName).toLowerCase();
  const format = Object.values(FILE_FORMATS).find(item => item.extensions.includes(extension));
  if (!format) return null;
  if (declaredMime && declaredMime !== format.mime && declaredMime !== "application/octet-stream") return null;
  if (!format.signature(data)) return null;
  // Basic completeness checks reject common truncated or disguised files.
  // These checks do not replace a decoder or malware scanning.
  if (format.mime === "image/jpeg" && (data.length < 4 || data.readUInt16BE(data.length - 2) !== 0xffd9)) return null;
  if (format.mime === "image/png" && (data.length < 20 || !data.subarray(-8, -4).equals(Buffer.from("IEND")))) return null;
  if (format.mime === "image/gif" && (data.length < 14 || data[data.length - 1] !== 0x3b)) return null;
  if (format.mime === "image/webp" && (data.length < 20 || data.readUInt32LE(4) + 8 !== data.length)) return null;
  if (format.mime === "application/pdf" &&
      (!/%%EOF\s*$/.test(data.subarray(-1024).toString("latin1")) ||
       /\/(?:JavaScript|JS|Launch|EmbeddedFile|OpenAction|AA)\b/i.test(data.toString("latin1")))) return null;
  return format.mime;
}

export function isSafeUploadPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 240 && /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(value);
}
