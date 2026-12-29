import mongoose from "mongoose";
import { createClient } from "@supabase/supabase-js";
import { parsePrivateAttachment, privateAttachmentReference } from "../src/utils/privateAttachment";
import {
  classifyStoredReference, classifyUploadObservation, diagnosticTag, openDiagnosticCursor,
  sealDiagnosticCursor, DiagnosticCursor, DiagnosticPhase,
} from "../src/utils/uploadDiagnostics";

// One bounded page per invocation. Never downloads, writes or deletes objects.
async function main() {
  const args = process.argv.slice(2);
  const option = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
  const uri = process.env.MONGO_URI, url = process.env.SUPABASE_URL;
  const apiKey = process.env.SUPABASE_SERVICE_ROLE_KEY, bucket = process.env.SUPABASE_PRIVATE_BUCKET;
  const key = process.env.UPLOAD_DIAGNOSTIC_KEY;
  const size = Number(option("--page-size") ?? 25);
  if (!args.includes("--dry-run") || !uri || !url || !apiKey || !bucket || !key || key.length < 32 ||
      bucket === "uploads" || !/^[a-zA-Z0-9_-]+$/.test(bucket) || !Number.isInteger(size) || size < 1 || size > 50) {
    throw new Error("Configuration or arguments missing");
  }
  const scope = diagnosticTag(JSON.stringify([uri, url, bucket]), key);
  const cursor: DiagnosticCursor = option("--cursor")
    ? openDiagnosticCursor(option("--cursor")!, key, scope) : { phase: "records" };
  const seal = (c: DiagnosticCursor) => sealDiagnosticCursor(c, key, scope);
  const storage = createClient(url, apiKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(5000) }) },
  }).storage;
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    const db = mongoose.connection.db!;
    const tag = (v: string) => diagnosticTag(v, key);
    const rows: Record<string, unknown>[] = [];
    let incomplete = false;
    let next: DiagnosticCursor = cursor;
    const advance = (phase: DiagnosticPhase, after?: string) => { next = { phase, ...(after ? { after } : {}) }; };
    const linkCount = async (reference: string) => {
      const [a, b] = await Promise.all([
        db.collection("reclamations").find({ attachements: reference }, { projection: { _id: 1 }, maxTimeMS: 1500 }).limit(3).toArray(),
        db.collection("notifications").find({ attachments: reference }, { projection: { _id: 1 }, maxTimeMS: 1500 }).limit(3).toArray(),
      ]);
      return a.length + b.length;
    };
    const observe = async (target: { bucket?: string; path?: string } | undefined) => {
      if (!target?.path || !target.bucket || ![bucket, "uploads"].includes(target.bucket)) return { state: "unknown" as const };
      const result = await storage.from(target.bucket).info(target.path);
      if (result.error) {
        const status = (result.error as { status?: number }).status;
        return { state: status === 404 ? "absent" as const : "unknown" as const };
      }
      const bytes = result.data.size ?? result.data.metadata?.size;
      return { state: "present" as const, ...(typeof bytes === "number" ? { bytes } : {}) };
    };
    if (cursor.phase === "records" || cursor.phase === "budgets") {
      const collection = db.collection<{ _id: string; [key: string]: any }>(cursor.phase === "records" ? "upload_records" : "upload_budgets");
      const page = await collection.find(cursor.after ? { _id: { $gt: cursor.after } } : {}, { maxTimeMS: 2000 })
        .sort({ _id: 1 }).limit(size + 1).toArray();
      for (const item of page.slice(0, size)) {
        try {
          if (cursor.phase === "budgets") {
            const holdMap = item.holds && typeof item.holds === "object" ? item.holds as Record<string, unknown> : {};
            const holdIds = Object.keys(holdMap);
            const holds = Object.values(holdMap).filter((v): v is number => typeof v === "number" && v >= 0);
            const held = holds.reduce((a, b) => a + b, 0);
            if (holdIds.length > 256 || holds.length !== holdIds.length) throw new Error("Invalid budget");
            const heldRecords = holdIds.length ? await db.collection<{ _id: string; [key: string]: any }>("upload_records")
              .find({ _id: { $in: holdIds }, ownerId: item._id }, { projection: { _id: 1 }, maxTimeMS: 1500 }).toArray() : [];
            const confirmed = await db.collection("upload_records").aggregate([
              { $match: { ownerId: item._id, state: "uploaded", _id: { $nin: holdIds } } },
              { $group: { _id: null, bytes: { $sum: "$bytes" } } },
            ], { maxTimeMS: 1500 }).toArray();
            const confirmedBytes = Number(confirmed[0]?.bytes ?? 0);
            const difference = typeof item.bytes === "number" ? item.bytes - held - confirmedBytes : null;
            rows.push({ id: tag(String(item._id)), chargedBytes: typeof item.bytes === "number" ? item.bytes : null, heldBytes: held,
              confirmedBytesWithoutHold: confirmedBytes, unexplainedBytes: difference,
              holdsWithoutRecord: holdIds.length - heldRecords.length,
              proposal: "review-legacy-and-confirmed-records-before-any-adjustment" });
            if (difference === null || difference < 0 || heldRecords.length !== holdIds.length) incomplete = true;
          } else {
            const observation = await observe(item.target);
            const ref = typeof item.reference === "string" ? item.reference :
              item.target?.bucket === bucket && typeof item.target?.path === "string"
                ? "cabunets-private:" + item.target.path : undefined;
            const links = ref ? await linkCount(ref) : 0;
            const budget = await db.collection("upload_budgets").findOne({ _id: item.ownerId } as never, { maxTimeMS: 1500 });
            const hold = budget?.holds?.[String(item._id)];
            const verifiedNeverStarted = item.state === "not_started" && observation.state === "absent" &&
              links === 0 && typeof hold === "number" && hold === item.bytes;
            if (observation.state === "unknown" || !ref) incomplete = true;
            const state = ["pending", "reserved", "uploading", "uploaded", "unknown", "not_started", "rejected"].includes(item.state)
              ? item.state : "unknown";
            rows.push({ id: tag(String(item._id)), owner: tag(String(item.ownerId)), state,
              reservedBytes: typeof item.bytes === "number" ? item.bytes : null, heldBytes: typeof hold === "number" ? hold : 0,
              observedBytes: "bytes" in observation ? observation.bytes : null, object: observation.state,
              links, classification: classifyUploadObservation(String(item.state), observation.state, links),
              proposedAdjustmentBytes: verifiedNeverStarted ? -hold : null,
              proposal: verifiedNeverStarted ? "review-conditional-release" : "review-only-no-automatic-release" });
          }
        } catch { incomplete = true; rows.push({ id: tag(String(item._id)), classification: "unverifiable" }); }
      }
      if (page.length > size) advance(cursor.phase, String(page[size - 1]._id));
      else advance(cursor.phase === "records" ? "budgets" : "objects");
    } else if (cursor.phase === "objects") {
      const check = await storage.getBucket(bucket);
      if (check.error || check.data?.public !== false) throw new Error("Private bucket unavailable");
      const page = await storage.from(bucket).listV2({ limit: size, with_delimiter: false, ...(cursor.after ? { cursor: cursor.after } : {}) });
      if (page.error || !page.data) throw new Error("Listing unavailable");
      for (const object of page.data.objects) {
        const path = object.key ?? object.name;
        const reference = "cabunets-private:" + path;
        const parsed = parsePrivateAttachment(reference);
        try {
          if (!parsed) { incomplete = true; rows.push({ id: tag(path), classification: "ownership-unknown" }); continue; }
          const record = await db.collection("upload_records").find({ "target.bucket": bucket, "target.path": path },
            { projection: { state: 1 }, maxTimeMS: 1500 }).limit(3).toArray();
          const links = await linkCount(reference);
          const state = record.length === 1 ? String(record[0].state) : "untracked";
          if (record.length > 1) incomplete = true;
          rows.push({ id: tag(path), observedBytes: typeof object.metadata?.size === "number" ? object.metadata.size : null, links, records: record.length,
            classification: classifyUploadObservation(state, "present", links) });
        } catch { incomplete = true; rows.push({ id: tag(path), classification: "unverifiable" }); }
      }
      if (page.data.hasNext && (!page.data.nextCursor || page.data.nextCursor === cursor.after)) throw new Error("Pagination incomplete");
      advance(page.data.hasNext ? "objects" : "reclamations", page.data.hasNext ? page.data.nextCursor : undefined);
    } else if (cursor.phase === "reclamations" || cursor.phase === "notifications") {
      const isComplaint = cursor.phase === "reclamations";
      const field = isComplaint ? "attachements" : "attachments";
      const [lastId, rawIndex] = (cursor.after ?? "").split(":");
      const startIndex = Number(rawIndex ?? 0);
      if (lastId && (!/^[a-f\d]{24}$/i.test(lastId) || !Number.isSafeInteger(startIndex) || startIndex < 0)) throw new Error("Invalid cursor");
      const filter = lastId ? { _id: { [startIndex ? "$gte" : "$gt"]: new mongoose.Types.ObjectId(lastId) } } : {};
      const page = await db.collection(cursor.phase).find(filter, { projection: { [field]: 1, type: 1 }, maxTimeMS: 2000 })
        .sort({ _id: 1 }).limit(size + 1).toArray();
      let visited = 0, position = cursor.after;
      for (const item of page.slice(0, size)) {
        visited++;
        const id = String(item._id);
        const refs = Array.isArray(item[field]) ? item[field].filter((r: unknown) => typeof r === "string") as string[] : [];
        if (!isComplaint && !["private", "whatsapp"].includes(item.type)) { position = id + ":0"; continue; }
        for (let i = id === lastId ? startIndex : 0; i < refs.length; i++) {
          if (rows.length >= size) { position = id + ":" + i; break; }
          const ref = refs[i];
          const classification = classifyStoredReference(ref, new URL(url).origin);
          let shared: boolean | null = null;
          try {
            if (ref.length > 2048) { incomplete = true; }
            else if (classification === "supabase-public" || classification === "local-public-candidate") {
              const escaped = ref.split(/[?#]/)[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              const pattern = new RegExp("^" + escaped + "(?:[?#]|$)");
              const [users, sellers, general] = await Promise.all([
                db.collection("users").findOne({ avatar: pattern }, { projection: { _id: 1 }, maxTimeMS: 1500 }),
                db.collection("vendeurs").findOne({ photoUrls: pattern }, { projection: { _id: 1 }, maxTimeMS: 1500 }),
                db.collection("notifications").findOne({ type: "general", attachments: pattern }, { projection: { _id: 1 }, maxTimeMS: 1500 }),
              ]);
              shared = !!(users || sellers || general);
            }
          } catch { incomplete = true; }
          rows.push({ resource: tag(String(item._id)), reference: tag(ref), classification, sharedCommercial: shared,
            proposal: classification === "private-reference" ? "keep" : "verify-ownership-and-backup-before-copy" });
          position = id + ":0";
        }
        if (rows.length >= size) {
          // Preserve the next index if the page ended inside this resource.
          if (!position?.startsWith(id + ":")) position = id + ":0";
          break;
        }
        position = id + ":0";
      }
      if (rows.length >= size || page.length > visited) advance(cursor.phase, position);
      else advance(isComplaint ? "notifications" : "done");
    }
    console.log(JSON.stringify({ mode: "read-only", phase: cursor.phase, incomplete,
      snapshot: false, rows, nextCursor: next.phase === "done" ? null : seal(next),
      retryCursor: incomplete ? seal(cursor) : undefined, done: next.phase === "done" && !incomplete }));
  } finally { await mongoose.disconnect(); }
}

main().catch(() => { console.error("Diagnostic incomplet ou indisponible. Vérifier la configuration et reprendre la page."); process.exitCode = 1; });
