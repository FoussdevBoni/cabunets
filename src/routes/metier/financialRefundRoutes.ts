import { Router, Request, Response, NextFunction } from "express";
import { authMiddleware } from "../../middlewares/authMiddleware";
import { cabupayCallbackAuth } from "../../middlewares/cabupayCallbackAuth";
import { FinancialRefund, RefundPolicy } from "../../models/FinancialRefund";
import { activateRefundPolicy, createRefundPolicy, disableRefundPolicy, decideRefund, executeRefund,
  refreshRefund, requestRefund, simulateRefund, refundAvailable, confirmRefundFee,
  confirmInitialFeeRestitution } from "../../services/metier/financialRefundService";
import { Order } from "../../models/Order";
import { RefundAdjustment } from "../../models/RefundAdjustment";
import { RefundOperation } from "../../models/RefundOperation";
import { refundProgress } from "../../services/metier/refundProgress";
import { approveSeriesOperation, executeSeriesOperation, refreshSeriesOperation, cancelSeriesApproval,
  confirmSeriesFee } from "../../services/metier/refundSeriesService";

const router = Router();
const validId = (s: string) => /^[a-f0-9]{24}$/i.test(s);
const actor = (req: Request) => String(req.user?.userId || "");
const admin = (req: Request, res: Response, next: NextFunction) => {
  if (req.user?.role !== "admin" || req.user.impersonatedBy) return res.sendStatus(403);
  next();
};
const handle = (fn: (req: Request) => Promise<any>) => async (req: Request, res: Response) => {
  try { res.setHeader("Cache-Control", "no-store"); return res.json(await fn(req)); }
  catch (e: any) { return res.status(e.statusCode || 503).json({ message: e.isOperational ? e.message : "Service indisponible." }); }
};
async function withProgress(rows: any[]) {
  const ids = rows.filter(r => r.series).map(r => String(r._id));
  const ops: any[] = ids.length ? await RefundOperation.find({ dossierId: { $in: ids } })
    .select("dossierId amount state active verifiedFinal").limit(10001).lean() : [];
  if (ops.length > 10000) throw new Error("Registre trop volumineux.");
  const groups = new Map<string, any[]>();
  for (const op of ops) groups.set(op.dossierId, [...(groups.get(op.dossierId) || []), op]);
  return rows.map(r => ({ ...r, progress: refundProgress(r, groups.get(String(r._id))) }));
}
const safe = (r: any, role: string) => role === "admin" ? r : {
  id: r._id, orderId: r.orderId, state: r.state, amount: r.amount, currency: r.currency,
  ...(r.series ? { series: true, completedAmount: r.progress?.completed || r.completedAmount || "0" } : {}),
  ...(r.progress ? { progress: r.progress } : {}),
  ...(role === "vendeur" ? { sellerBase: r.sellerBase, baseCurrency: r.baseCurrency } : {})
};
router.post("/cabupay-callback", cabupayCallbackAuth, (_req, res) => res.sendStatus(503));
router.use(authMiddleware);
router.get("/policies", admin, handle(async () => RefundPolicy.find().sort({ createdAt: -1 }).limit(100).lean()));
router.post("/policies", admin, handle(req => createRefundPolicy(req.body, actor(req))));
router.post("/policies/:id/activate", admin, handle(req => activateRefundPolicy(req.params.id, actor(req), req.body.confirmation)));
router.post("/policies/disable", admin, handle(req => disableRefundPolicy(actor(req), req.body.confirmation)));
router.get("/order-search", admin, handle(async req => {
  const query = typeof req.query.q === "string" ? req.query.q.trim().toUpperCase().replace(/^ORD-/, "") : "";
  if (query && !/^[A-F0-9]{4,8}$/.test(query)) throw Object.assign(new Error(), { statusCode: 400 });
  const filter: any = { status: { $in: ["COMPLETED", "DELIVERED"] }, depositPaymentStatus: "COMPLETED" };
  if (query) filter.$expr = { $regexMatch: { input: { $toUpper: { $toString: "$_id" } }, regex: query + "$" } };
  const rows = await Order.find(filter).select("_id price currency status").sort({ _id: -1 }).limit(30).maxTimeMS(3000).lean();
  return rows.map(o => ({ id: String(o._id), reference: "ORD-" + String(o._id).slice(-8).toUpperCase(),
    amount: o.price, currency: o.currency, status: o.status }));
}));
router.get("/debts", admin, handle(async () => {
  const rows: any[] = await RefundAdjustment.find({ debtInitial: { $gt: 0 } }).sort({ createdAt: -1 }).limit(100).lean();
  return rows.map(a => ({ refundId: a.refundId, sellerId: a.sellerId, currency: a.currency,
    initial: a.debtInitial, recovered: a.recovered, remaining: a.debtInitial - a.recovered,
    policyId: a.policyId, recoveries: a.recoveries }));
}));
router.get("/orders/:id/simulate", admin, handle(req => simulateRefund(req.params.id)));
router.get("/orders/:id/availability", handle(async req => ({
  available: req.user?.role === "client" && !req.user.impersonatedBy && await refundAvailable(req.params.id, actor(req))
})));
router.get("/orders/:id", handle(async req => {
  if (!validId(req.params.id)) throw Object.assign(new Error(), { statusCode: 400 });
  const role = req.user?.role || "", userId = actor(req);
  const r: any = await FinancialRefund.findOne({ orderId: req.params.id,
    ...(role === "admin" && !req.user?.impersonatedBy ? {} : role === "vendeur" ? { sellerId: userId } : { clientId: userId }) }).lean();
  return r ? safe((await withProgress([r]))[0], role) : null;
}));
router.get("/", handle(async req => {
  const role = req.user?.role || "", userId = actor(req);
  const filter = role === "admin" && !req.user?.impersonatedBy ? {} :
    role === "vendeur" ? { sellerId: userId } : { clientId: userId };
  const before = req.query.before;
  if (before !== undefined && (typeof before !== "string" || !validId(before))) throw Object.assign(new Error(), { statusCode: 400 });
  const rows: any[] = await FinancialRefund.find({ ...filter, ...(before ? { _id: { $lt: before } } : {}) })
    .sort({ _id: -1 }).limit(51).lean();
  return { items: (await withProgress(rows.slice(0, 50))).map(r => safe(r, role)), next: rows.length > 50 ? String(rows[49]._id) : null };
}));
router.post("/", handle(async req => {
  if (req.user?.impersonatedBy || !["admin", "client"].includes(req.user?.role || ""))
    throw Object.assign(new Error(), { statusCode: 403 });
  const r = await requestRefund(req.body.orderId, actor(req), req.user!.role, req.body.reason,
    req.body.evidence, req.body.reclamationId, req.user!.role === "admin" && req.body.series === true);
  return safe(r, req.user!.role);
}));
router.get("/:id/operations", handle(async req => {
  if (!validId(req.params.id)) throw Object.assign(new Error(), { statusCode: 400 });
  const role = req.user?.role || "", userId = actor(req);
  const r: any = await FinancialRefund.findOne({ _id: req.params.id,
    ...(role === "admin" && !req.user?.impersonatedBy ? {} : role === "vendeur" ? { sellerId: userId } : { clientId: userId }) }).lean();
  if (!r?.series) return [];
  const ops: any[] = await RefundOperation.find({ dossierId: req.params.id }).sort({ createdAt: 1, _id: 1 }).lean();
  return role === "admin" && !req.user?.impersonatedBy ? ops : ops.map(o => ({ _id: o._id, amount: o.amount, currency: o.currency, state: o.state }));
}));
router.post("/:id/operations/approve", admin, handle(req => approveSeriesOperation(req.params.id, actor(req), req.body)));
router.post("/:id/operations/simulate", admin, handle(req => approveSeriesOperation(req.params.id, actor(req), req.body, true)));
router.post("/:id/operations/execute", admin, handle(req => executeSeriesOperation(req.params.id, actor(req), req.body.confirmation)));
router.post("/:id/operations/cancel", admin, handle(req => cancelSeriesApproval(req.params.id, actor(req), req.body.confirmation)));
router.post("/operations/:id/check", admin, handle(req => refreshSeriesOperation(req.params.id)));
router.post("/operations/:id/fees/confirm", admin, handle(req => confirmSeriesFee(req.params.id, actor(req), req.body, false)));
router.post("/operations/:id/restitution/confirm", admin, handle(req => confirmSeriesFee(req.params.id, actor(req), req.body, true)));
router.post("/:id/decision", admin, handle(req => decideRefund(req.params.id, actor(req), req.body.action, req.body.confirmation)));
router.post("/:id/execute", admin, handle(req => executeRefund(req.params.id, actor(req), req.body.confirmation)));
router.post("/:id/fees/confirm", admin, handle(req => confirmRefundFee(req.params.id, actor(req), req.body)));
router.post("/:id/restitution/confirm", admin, handle(req => confirmInitialFeeRestitution(req.params.id, actor(req), req.body)));
router.post("/:id/check", admin, handle(req => {
  if (!validId(req.params.id)) throw Object.assign(new Error(), { statusCode: 400 });
  return refreshRefund(req.params.id);
}));
export default router;
