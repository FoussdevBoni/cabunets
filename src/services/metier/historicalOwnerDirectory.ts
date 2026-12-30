import { Types } from "mongoose";
import User from "../../models/User";
import Retrait from "../../models/Retrait";
import { HistoricalDecision } from "../../models/HistoricalDecision";
import { ValidationError } from "../../utils/errors";

const accents: Record<string, string> = {
  a: "aàáâãäå", c: "cç", e: "eèéêë", i: "iìíîï", n: "nñ", o: "oòóôõö", u: "uùúûü", y: "yýÿ"
};

// Recherche littérale, tolérante aux accents et aux espaces copiés.
export function ownerSearchPattern(input: string) {
  const normalized = input.normalize("NFC").replace(/[\u200B-\u200D\uFEFF]/g, "").trim().replace(/\s+/g, " ").slice(0, 80);
  return Array.from(normalized).map(char => {
    if (/\s/u.test(char)) return "\\s+";
    const group = accents[char.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")];
    return group ? "[" + group + "]" : char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }).join("");
}

export async function historicalOwnerDirectory(q: string, cursor: string) {
  if (cursor && !/^[a-f\d]{24}$/i.test(cursor)) throw new ValidationError("Page de vendeurs invalide.");
  const pattern = ownerSearchPattern(q);
  const sellers = await User.find({ role: "vendeur", ...(cursor ? { _id: { $lt: new Types.ObjectId(cursor) } } : {}),
    ...(pattern ? { $or: [{ username: { $regex: pattern, $options: "i" } }, { email: { $regex: pattern, $options: "i" } }] } : {}) })
    .select("_id username isActive").sort({ _id: -1 }).limit(26).maxTimeMS(5000).lean();
  const page = sellers.slice(0, 25);
  let counts: Map<string, number> | null = new Map();
  if (page.length) {
    try {
      const rows = await Retrait.aggregate([
        { $match: { vendeurId: { $in: page.map(s => s._id) }, type: { $ne: "cabunet" },
          financialSnapshot: null, status: { $in: ["COMPLETED", "ACCEPTED", "PENDING"] } } },
        { $set: { claimKey: { $concat: ["withdrawal:", { $toString: "$_id" }] } } },
        { $lookup: { from: HistoricalDecision.collection.name, localField: "claimKey", foreignField: "claimKey", as: "reviews" } },
        { $match: { "reviews.0": { $exists: false } } },
        { $group: { _id: "$vendeurId", count: { $sum: 1 } } }
      ]).option({ maxTimeMS: 5000 });
      counts = new Map(rows.map(r => [String(r._id), r.count]));
    } catch { counts = null; }
  }
  return { rows: page.map(s => ({ owner: "vendeur:" + s._id, label: s.username?.trim() || "Vendeur " + String(s._id).slice(-6),
    active: s.isActive, pendingWithdrawals: counts === null ? null : counts.get(String(s._id)) || 0 })),
    nextCursor: sellers.length > 25 ? String(page[page.length - 1]._id) : null };
}
