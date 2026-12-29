import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { Server } from "socket.io";
import nodemailer from "nodemailer";

test("Socket.IO accepts a local WebSocket connection", { timeout: 10000 }, async () => {
  const http = createServer();
  const io = new Server(http);
  const socketRequire = createRequire(require.resolve("socket.io"));
  const engineRequire = createRequire(socketRequire.resolve("engine.io"));
  const WebSocket = engineRequire("ws");
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  assert.ok(address && typeof address !== "string");
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/socket.io/?EIO=4&transport=websocket`);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.on("error", reject);
      socket.on("message", (data: Buffer) => {
        const packet = data.toString();
        if (packet.startsWith("0")) socket.send("40");
        else if (packet.startsWith("40")) resolve();
      });
    });
  } finally {
    socket.terminate();
    await new Promise<void>(resolve => io.close(() => resolve()));
  }
});

test("Nodemailer composes mail locally without contacting SMTP", async () => {
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
  const message = await transport.sendMail({
    from: "sender@example.invalid", to: "recipient@example.invalid",
    subject: "Local test", text: "Plain", html: "<p>HTML</p>",
  });
  assert.ok(Buffer.isBuffer(message.message));
  assert.match(message.message.toString(), /multipart\/alternative/);
});
