import multer from "multer";
import { Request } from "express";
import { RequestHandler } from "express";

export const uploadBodyDeadline: RequestHandler = (req, res, next) => {
  const length = req.headers["content-length"];
  if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > 21 * 1024 * 1024)) {
    return res.status(413).json({ message: "Requête de fichiers trop volumineuse." });
  }
  // Bound slow/incomplete bodies independently of provider processing time.
  const timer = setTimeout(() => {
    if (!res.headersSent) {
      res.once("finish", () => req.destroy());
      res.status(408).end();
    } else req.destroy();
  }, 60000);
  timer.unref();
  const clear = () => clearTimeout(timer);
  req.once("end", clear);
  req.once("close", clear);
  res.once("close", clear);
  next();
};

// Multer's per-file limit does not bound the sum of files in a request.
export function boundedUploadStorage(maxBytes = 20 * 1024 * 1024): multer.StorageEngine {
  const totals = new WeakMap<Request, number>();
  return {
    _handleFile(req, file, callback) {
      const chunks: Buffer[] = [];
      let size = 0, done = false;
      const finish = (error?: Error, info?: Partial<Express.Multer.File>) => {
        if (done) return;
        done = true;
        callback(error, info);
      };
      file.stream.on("data", (chunk: Buffer) => {
        if (done) return;
        const total = (totals.get(req) ?? 0) + chunk.length;
        totals.set(req, total);
        if (total > maxBytes) {
          chunks.length = 0;
          finish(new multer.MulterError("LIMIT_FILE_SIZE"));
          return;
        }
        size += chunk.length;
        chunks.push(chunk);
      });
      file.stream.once("error", error => finish(error));
      file.stream.once("end", () => { if (!done) finish(undefined, { buffer: Buffer.concat(chunks, size), size }); });
    },
    _removeFile(_req, file, callback) {
      delete (file as Partial<Express.Multer.File>).buffer;
      callback(null);
    },
  };
}
