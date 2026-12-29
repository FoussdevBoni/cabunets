import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import { MongoMemoryReplSet } from "mongodb-memory-server";

test("API authorization stays scoped to the authenticated user and admin", { timeout: 600000 }, async t => {
  process.env.NODE_ENV = "test";
  process.env.JWT_SECRET = "cabunets-session02-isolated-test-secret";
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "session02-test-only-not-a-secret";
  const repl = await MongoMemoryReplSet.create({ instanceOpts: [{ launchTimeout: 120000 }], replSet: { count: 1, storageEngine: "wiredTiger" } });
  let server: any;
  try {
    await mongoose.connect(repl.getUri("cabunets_security_session02"));
    const express = (await import("express")).default;
    const User = (await import("../src/models/User")).default;
    const { Client } = await import("../src/models/Client");
    const { Vendeur } = await import("../src/models/Vendeur");
    const { Admin } = await import("../src/models/Admin");
    const { Order } = await import("../src/models/Order");
    const { Offre } = await import("../src/models/Offre");
    const Notification = (await import("../src/models/Notification")).default;
    const Reclamation = (await import("../src/models/Reclamation")).default;
    const Retrait = (await import("../src/models/Retrait")).default;
    const { notificationService } = await import("../src/services/utilitaires/notificationService");
    const { cabupayWhatsappService } = await import("../src/services/providers/cabupayWhatsappService");
    const { uploadService } = await import("../src/services/utilitaires/uploadService");
    const { WalletService } = await import("../src/services/metier/walletService");
    const { reclamationService } = await import("../src/services/metier/reclamationService");

    const app = express();
    app.use(express.json());
    app.use("/api/auth", (await import("../src/routes/metier/authRoutes")).default);
    app.use("/api/wallet", (await import("../src/routes/metier/walletRoutes")).default);
    app.use("/api/retraits", (await import("../src/routes/metier/retraitRoutes")).default);
    app.use("/api/notifications", (await import("../src/routes/utilitaires/notificationRoutes")).default);
    app.use("/api/reclamations", (await import("../src/routes/metier/reclamationRoutes")).default);
    app.use("/api/offres", (await import("../src/routes/metier/offreRoutes")).default);
    app.use("/api/vendeurs", (await import("../src/routes/metier/vendeurRoutes")).default);
    app.use("/api/upload", (await import("../src/routes/utilitaires/uploadRoutes")).default);
    app.use("/api/files", (await import("../src/routes/utilitaires/fileRoutes")).default);
    app.use("/api/email", (await import("../src/routes/utilitaires/emailRoutes")).default);
    await Promise.all([User.init(), Client.init(), Vendeur.init(), Admin.init(), Order.init(), Offre.init(), Notification.init(), Reclamation.init(), Retrait.init()]);

    const clientA = await User.create({ email: "client-a@session02.invalid", password: "TestPassword123", role: "client" });
    const clientB = await User.create({ email: "client-b@session02.invalid", password: "TestPassword123", role: "client" });
    const sellerA = await User.create({ email: "seller-a@session02.invalid", password: "TestPassword123", role: "vendeur" });
    const sellerB = await User.create({ email: "seller-b@session02.invalid", password: "TestPassword123", role: "vendeur" });
    const admin = await User.create({ email: "admin@session02.invalid", password: "TestPassword123", role: "admin" });
    await Promise.all([
      Client.create({ _id: clientA._id, whatsappNumber: "+243810000001" }),
      Client.create({ _id: clientB._id, whatsappNumber: "+243810000002" }),
      Vendeur.create({ _id: sellerA._id, whatsappNumber: "+243820000001", paymentAmount: 0 }),
      Vendeur.create({ _id: sellerB._id, whatsappNumber: "+243820000002", paymentAmount: 0 }),
      Admin.create({ _id: admin._id }),
    ]);
    const token = (user: any) => jwt.sign({ id: String(user._id), role: user.role }, process.env.JWT_SECRET!, { expiresIn: "1h" });
    const headers = (user?: any) => user ? { Authorization: `Bearer ${token(user)}` } : {};
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.on("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}/api`;
    const json = async (path: string, user: any | undefined, init: any = {}) => {
      const response = await fetch(base + path, {
        ...init,
        headers: { ...headers(user), ...(init.headers || {}), ...(init.body && !(init.body instanceof FormData) ? { "Content-Type": "application/json" } : {}) },
        body: init.body && !(init.body instanceof FormData) ? JSON.stringify(init.body) : init.body,
      });
      return { status: response.status, body: await response.json().catch(() => ({})) as any };
    };

    await t.test("wallets require authentication, isolate sellers, and reserve aggregate wallets for admins", async child => {
      let walletCalls = 0;
      child.mock.method(WalletService.prototype, "getWalletDisponible", async (id: string) => { walletCalls++; return { vendeurId: id } as any; });
      child.mock.method(WalletService.prototype, "getAllWallets", async () => [{ test: true }] as any);
      assert.equal((await json(`/wallet/${sellerA.id}`, undefined)).status, 401);
      assert.equal((await json(`/wallet/${sellerB.id}`, sellerA)).status, 403);
      assert.equal(walletCalls, 0, "a denied cross-seller read must not reach the wallet service");
      assert.equal((await json(`/wallet/${sellerA.id}`, sellerA)).status, 200);
      assert.equal(walletCalls, 1);
      assert.equal((await json("/wallet/all", clientA)).status, 403);
      assert.equal((await json("/wallet/all", admin)).status, 200);
    });

    await t.test("withdrawal listing is seller-scoped and administrative validation is role-gated", async () => {
      const own = await Retrait.create({ vendeurId: sellerA._id, vendeur: sellerA._id, amount: 10, currency: "CDF", status: "PENDING", methodPayment: { type: "Momo", number: "+243820000001", intitule: "A" } });
      await Retrait.create({ vendeurId: sellerB._id, vendeur: sellerB._id, amount: 20, currency: "CDF", status: "PENDING", methodPayment: { type: "Momo", number: "+243820000002", intitule: "B" } });
      const listing = await json(`/retraits?vendeurId=${sellerB.id}`, sellerA);
      assert.equal(listing.status, 200);
      assert.deepEqual(listing.body.map((item: any) => String(item.vendeurId)), [String(sellerA._id)]);
      assert.equal((await json(`/retraits/${own.id}/validate`, sellerA, { method: "PUT", body: {} })).status, 403);
      assert.equal((await json("/retraits", clientA, { method: "POST", body: { vendeurId: sellerA.id, amount: 1 } })).status, 403);
      assert.equal((await json(`/retraits/${new mongoose.Types.ObjectId()}`, sellerA)).status, 404);
    });

    await t.test("notifications are scoped by receiver and resend is cooled down without real delivery", async child => {
      const general = await Notification.create({ title: "General", body: "Info", type: "general" });
      const privateA = await Notification.create({ title: "A", body: "Privé", type: "private", receivers: [String(clientA._id)] });
      const privateB = await Notification.create({ title: "B", body: "Privé", type: "private", receivers: [String(clientB._id)] });
      const whatsapp = await Notification.create({ title: "Annonce", body: "Test", type: "whatsapp", receivers: [String(clientA._id)] });
      const list = await json("/notifications", clientA);
      assert.equal(list.status, 200);
      assert.ok(list.body.some((row: any) => row._id === String(general._id)));
      assert.ok(list.body.some((row: any) => row._id === String(privateA._id)));
      assert.ok(!list.body.some((row: any) => row._id === String(privateB._id)));
      assert.equal((await json(`/notifications/receiver/${clientB.id}`, clientA)).status, 403);
      assert.equal((await json(`/notifications/${privateB.id}`, clientA)).status, 403);
      assert.equal((await json(`/notifications/${privateA.id}/read`, clientA, { method: "POST", body: { userId: String(clientB._id) } })).status, 200);
      assert.ok((await Notification.findById(privateA._id))!.readBy.includes(String(clientA._id)));
      assert.ok(!(await Notification.findById(privateA._id))!.readBy.includes(String(clientB._id)));
      assert.equal((await json("/notifications", clientA, { method: "POST", body: { title: "x", body: "y" } })).status, 403);
      let sends = 0;
      child.mock.method(cabupayWhatsappService, "notifyAnnonce", async () => { sends++; return true; });
      const first = await json(`/notifications/${whatsapp.id}/resend-whatsapp`, admin, { method: "POST", body: {} });
      const second = await json(`/notifications/${whatsapp.id}/resend-whatsapp`, admin, { method: "POST", body: {} });
      assert.equal(first.status, 200);
      assert.equal(second.status, 429);
      assert.equal(sends, 1);
    });

    await t.test("complaints bind to the authenticated owner and protect another owner's record", async () => {
      const created = await json("/reclamations", clientA, { method: "POST", body: { userId: String(clientB._id), objet: "Test", description: "Support", statut: "resolue" } });
      assert.equal(created.status, 201);
      const complaint = created.body.reclamation;
      assert.equal(complaint.userId, String(clientA._id));
      assert.equal(complaint.statut, "soumise");
      assert.equal((await json(`/reclamations/${complaint._id}`, clientB)).status, 403);
      const changed = await json(`/reclamations/${complaint._id}`, clientA, { method: "PUT", body: { statut: "resolue", objet: "Updated" } });
      assert.equal(changed.status, 200);
      assert.equal((await Reclamation.findById(complaint._id))!.statut, "soumise");
      assert.equal((await json("/reclamations", undefined)).status, 401);
    });

    await t.test("complaints validate related orders and attachment ownership", async child => {
      const offer = await Offre.create({
        vendeurId: sellerA._id,
        vendeurName: "Seller A",
        network: "Airtel",
        priceFC: 1000,
        priceUSD: 1,
        units: 100,
      });
      const orderA = await Order.create({
        phoneNumber: "+243810000001",
        units: 100,
        price: 1000,
        currency: "CDF",
        network: "Airtel",
        offerId: String(offer._id),
        vendeurId: String(sellerA._id),
        vendeurName: "Seller A",
        clientId: String(clientA._id),
        status: "PENDING",
      });
      const ownFile = `cabunets-private:reclamations/${clientA.id}/12345678-1234-4123-8123-123456789abc.png`;
      const foreignFile = `cabunets-private:reclamations/${clientB.id}/12345678-1234-4123-8123-123456789abc.png`;
      const create = (user: any, linkedEntities: unknown, attachements: unknown) => json("/reclamations", user, {
        method: "POST",
        body: { objet: "Commande", description: "Demande de vérification", linkedEntities, attachements },
      });

      const valid = await create(clientA, [{ type: "order", id: String(orderA._id) }], [ownFile]);
      assert.equal(valid.status, 201);
      assert.equal((await Reclamation.findById(valid.body.reclamation._id))!.attachements?.[0], ownFile);

      const foreignOrder = await create(clientB, [{ type: "order", id: String(orderA._id) }], []);
      assert.equal(foreignOrder.status, 403);
      const foreignAttachment = await create(clientA, [], [foreignFile]);
      assert.equal(foreignAttachment.status, 403);
      const externalAttachment = await create(clientA, [], ["https://outside.example/private.png"]);
      assert.equal(externalAttachment.status, 400);
      const missingOrder = await create(clientA, [{ type: "order", id: "507f1f77bcf86cd799439011" }], []);
      assert.equal(missingOrder.status, 404);

      const complaint = valid.body.reclamation;
      const update = await json(`/reclamations/${complaint._id}`, clientA, {
        method: "PUT",
        body: { attachements: [ownFile, foreignFile] },
      });
      assert.equal(update.status, 403);
      assert.deepEqual((await Reclamation.findById(complaint._id))!.attachements, [ownFile]);

      child.mock.method(reclamationService, "createReclamation", async () => {
        throw new Error("private database connection detail");
      });
      const failed = await create(clientA, [], []);
      assert.equal(failed.status, 500);
      assert.equal(failed.body.error, "Erreur lors de la création de la réclamation");
      assert.equal("details" in failed.body, false);
      assert.doesNotMatch(JSON.stringify(failed.body), /private database connection detail/);
    });

    await t.test("login uses the same failure response for unknown users and bad passwords", async () => {
      const unknown = await json("/auth/login", undefined, {
        method: "POST",
        body: { email: "missing@session02.invalid", password: "WrongPassword123" },
      });
      const wrongPassword = await json("/auth/login", undefined, {
        method: "POST",
        body: { email: clientA.email, password: "WrongPassword123" },
      });
      assert.equal(unknown.status, 401);
      assert.equal(wrongPassword.status, 401);
      assert.equal(unknown.body.message, wrongPassword.body.message);
    });

    await t.test("offers and private attachments enforce ownership", async child => {
      const offer = await Offre.create({ vendeurId: sellerA._id, vendeurName: "Seller A", network: "Airtel", priceFC: 1000, priceUSD: 1, units: 100 });
      assert.equal((await json(`/offres/${offer.id}`, sellerB, { method: "PUT", body: { priceFC: 99 } })).status, 404);
      assert.equal((await json(`/offres/${offer.id}`, clientA, { method: "DELETE" })).status, 403);
      assert.equal((await json(`/offres/${offer.id}`, sellerA, { method: "PUT", body: { priceFC: 1100, vendeurId: sellerB.id } })).status, 200);
      assert.equal(String((await Offre.findById(offer.id))!.vendeurId), sellerA.id);
      const publicSeller = await json(`/vendeurs/${sellerA.id}`, undefined);
      assert.equal(publicSeller.status, 200);
      assert.equal(publicSeller.body.email, undefined);
      assert.equal(publicSeller.body.stats, undefined);
      const { privateAttachmentService } = await import("../src/services/utilitaires/privateAttachmentService");
      let signs = 0;
      child.mock.method(privateAttachmentService, "signedUrl", async () => { signs++; return "https://storage.example.test/temporary"; });
      const reference = `cabunets-private:reclamations/${clientA.id}/12345678-1234-4123-8123-123456789abc.png`;
      const path = `/upload/private-url?reference=${encodeURIComponent(reference)}`;
      assert.equal((await json(path, undefined)).status, 401);
      assert.equal((await json(path, clientB)).status, 403);
      assert.equal(signs, 0);
      assert.equal((await json(path, clientA)).status, 200);
      assert.equal((await json(path, admin)).status, 200);
      assert.equal(signs, 2);
      const notificationRef = `cabunets-private:notifications/${admin.id}/12345678-1234-4123-8123-123456789abc.png`;
      const notificationPath = `/upload/private-url?reference=${encodeURIComponent(notificationRef)}`;
      assert.equal((await json(notificationPath, clientA)).status, 403);
      await Notification.create({ title: "Privé", body: "Test", type: "private", receivers: [clientA.id], attachments: [notificationRef] });
      assert.equal((await json(notificationPath, clientA)).status, 200);
      assert.equal((await json(notificationPath, clientB)).status, 403);
      assert.equal(signs, 3);
      const legacy = `https://example.supabase.co/storage/v1/object/public/uploads/users/${clientA.id}/claim.png`;
      assert.equal((await json("/reclamations", clientA, { method: "POST", body: { objet: "Test", attachements: [legacy] } })).status, 400);
    });

    await t.test("offer validation and concurrent edits preserve the latest version", async () => {
      const offer = await Offre.create({ vendeurId: sellerA._id, vendeurName: "Seller A", network: "Airtel",
        priceFC: 1000, priceUSD: 1, units: 100 });
      const path = `/offres/${offer.id}`;
      for (const fields of [{ priceFC: 0 }, { priceUSD: -1 }, { units: 1.5 }, { network: "Unknown" }]) {
        assert.equal((await json(path, sellerA, { method: "PUT", body: fields })).status, 400);
      }
      const results = await Promise.all([1100, 1200].map(priceFC =>
        json(path, sellerA, { method: "PUT", body: { priceFC, expectedVersion: 0 } })));
      assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
      const saved = (await Offre.findById(offer.id))!;
      assert.equal(saved.__v, 1);
      assert.ok([1100, 1200].includes(saved.priceFC));
      assert.equal((await json(path, sellerA, { method: "PUT", body: { priceFC: 1300, expectedVersion: 0 } })).status, 409);
    });

    await t.test("tokens without expiry and spoofed roles are rejected", async () => {
      const noExpiry = jwt.sign({ id: clientA.id, role: "client" }, process.env.JWT_SECRET!);
      const wrongRole = jwt.sign({ id: clientA.id, role: "admin" }, process.env.JWT_SECRET!, { expiresIn: "1h" });
      for (const token of [noExpiry, wrongRole]) {
        const response = await fetch(base + "/auth/me", { headers: { Authorization: "Bearer " + token } });
        assert.equal(response.status, 401);
      }
    });

    await t.test("uploads enforce owner paths and content signatures; email and files stay admin-only", async child => {
      let uploads = 0;
      child.mock.method(uploadService, "upload", async () => { uploads++; return "https://example.invalid/upload.png"; });
      const png = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aVQAAAAASUVORK5CYII=", "base64"));
      const form = (path: string, bytes = png) => {
        const formData = new FormData();
        formData.set("path", path);
        formData.set("file", new Blob([bytes], { type: "image/png" }), "image.png");
        return formData;
      };
      assert.equal((await json("/upload", undefined, { method: "POST", body: form(`users/${clientA.id}`) })).status, 401);
      assert.equal((await json("/upload", clientA, { method: "POST", body: form(`users/${clientB.id}`) })).status, 403);
      assert.equal(uploads, 0);
      assert.equal((await json("/upload", clientA, { method: "POST", body: form(`users/${clientA.id}`, new TextEncoder().encode("not a png")) })).status, 400);
      const allowed = await json("/upload", clientA, { method: "POST", body: form(`users/${clientA.id}`) });
      assert.equal(allowed.status, 200);
      assert.equal(uploads, 1);
      assert.equal((await json("/files/list", clientA)).status, 403);
      assert.equal((await json("/email/send", clientA, { method: "POST", body: { to: "x@example.invalid", subject: "x", body: "x" } })).status, 403);
      assert.equal((await json("/email/send", undefined, { method: "POST", body: {} })).status, 401);
      assert.equal((await json("/email/send", admin, { method: "POST", body: { to: "not-an-email", subject: "x", text: "x" } })).status, 400);

      const invalidLocalFile = new FormData();
      invalidLocalFile.set("fileType", "securitytest");
      invalidLocalFile.set("customPath", "session02");
      invalidLocalFile.set("file", new Blob(["not a PDF"], { type: "application/pdf" }), "invalid.pdf");
      const rejectedFile = await json("/files/upload", admin, { method: "POST", body: invalidLocalFile });
      assert.equal(rejectedFile.status, 400);
    });
  } finally {
    if (server) await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await mongoose.disconnect();
    await repl.stop();
  }
});
