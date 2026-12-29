import { Request, Response } from "express";
import { CabupayInbox } from "../../services/metier/cabupayInbox";

export async function inboxSummary(_req: Request, res: Response) {
  try {
    const data = await CabupayInbox.aggregate([{ $match: { state: { $in: ["pending", "review"] } } },
      { $group: { _id: "$state", count: { $sum: 1 }, oldest: { $min: "$receivedAt" }, nextAttempt: { $min: "$nextAttemptAt" } } }]);
    return res.json({ success: true, data });
  } catch { return res.sendStatus(503); }
}
export async function inboxCases(_req: Request, res: Response) {
  try {
    const data = await CabupayInbox.find({ state: { $in: ["pending", "review"] } })
      .select("kind state reason receivedAt lastAttemptAt nextAttemptAt attempts").sort({ receivedAt: 1 }).limit(100).lean();
    return res.json({ success: true, data });
  } catch { return res.sendStatus(503); }
}
export async function inboxDetails(req: Request, res: Response) {
  if (!/^[a-f0-9]{64}$/.test(req.params.id)) return res.sendStatus(400);
  try {
    const data = await CabupayInbox.findById(req.params.id).select("kind state reason receivedAt lastAttemptAt nextAttemptAt attempts history").lean();
    return data ? res.json({ success: true, data }) : res.sendStatus(404);
  } catch { return res.sendStatus(503); }
}
export async function retryInbox(req: Request, res: Response) {
  if (!/^[a-f0-9]{64}$/.test(req.params.id)) return res.sendStatus(400);
  try {
    const result = await CabupayInbox.updateOne({ _id: req.params.id, state: "review",
      reason: { $ne: "EVENT_CONTENT_CONFLICT" },
      $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: new Date() } }] },
    { $set: { state: "pending", nextAttemptAt: new Date(), attempts: 0 },
      $push: { history: { $each: [{ at: new Date(), result: "manual_retry" }], $slice: -30 } },
      $unset: { lease: 1, leaseUntil: 1 } });
    return result.matchedCount ? res.status(202).json({ success: true }) : res.sendStatus(409);
  } catch { return res.sendStatus(503); }
}
