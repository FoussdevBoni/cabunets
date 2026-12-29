const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const http = require("node:http");
const { createRequire } = require("node:module");
const { Server } = require("socket.io");

test("SMTP service sends only to a local simulated server", { timeout: 15000 }, async () => {
  const received = [];
  const server = net.createServer(socket => {
    socket.setEncoding("utf8");
    socket.write("220 localhost ESMTP test\r\n");
    let buffer = "", inData = false;
    socket.on("data", chunk => {
      buffer += chunk;
      while (buffer.includes("\n")) {
        const end = buffer.indexOf("\n");
        const line = buffer.slice(0, end).replace(/\r$/, "");
        buffer = buffer.slice(end + 1);
        if (inData) {
          if (line === ".") { inData = false; socket.write("250 queued\r\n"); }
          else received.push(line);
        } else if (/^(EHLO|HELO)/i.test(line)) socket.write("250-localhost\r\n250 AUTH PLAIN\r\n");
        else if (/^AUTH/i.test(line)) socket.write("235 authenticated\r\n");
        else if (/^DATA/i.test(line)) { inData = true; socket.write("354 send data\r\n"); }
        else if (/^QUIT/i.test(line)) socket.end("221 bye\r\n");
        else socket.write("250 OK\r\n");
      }
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  Object.assign(process.env, { SMTP_HOST: "127.0.0.1", SMTP_PORT: String(server.address().port),
    SMTP_SECURE: "false", SMTP_USER: "test", SMTP_PASS: "test", SMTP_FROM: "sender@example.invalid" });
  try {
    const { smtpService } = require("../src/services/providers/smtpService");
    await smtpService.send({ to: "recipient@example.invalid", subject: "Local test", html: "<p>HTML</p>", text: "Plain" });
    assert.match(received.join("\n"), /multipart\/alternative/);
    assert.match(received.join("\n"), /recipient@example\.invalid/);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("Socket.IO authenticates and exchanges messages after a local reconnect", { timeout: 15000 }, async () => {
  const httpServer = http.createServer();
  const io = new Server(httpServer);
  io.use((socket, next) => socket.handshake.auth.token === "local-test" ? next() : next(new Error("unauthorized")));
  io.on("connection", socket => socket.on("probe", (value, ack) => ack(value)));
  await new Promise(resolve => httpServer.listen(0, "127.0.0.1", resolve));
  const socketRequire = createRequire(require.resolve("socket.io"));
  const engineRequire = createRequire(socketRequire.resolve("engine.io"));
  const WebSocket = engineRequire("ws");
  async function connect() {
    const socket = new WebSocket(`ws://127.0.0.1:${httpServer.address().port}/socket.io/?EIO=4&transport=websocket`);
    await new Promise((resolve, reject) => {
      socket.on("error", reject);
      socket.on("message", data => {
        const packet = data.toString();
        if (packet.startsWith("0")) socket.send('40{"token":"local-test"}');
        else if (packet.startsWith("40")) resolve();
      });
    });
    await new Promise((resolve, reject) => {
      socket.once("error", reject);
      socket.on("message", data => { if (data.toString() === '431["ok"]') resolve(); });
      socket.send('421["probe","ok"]');
    });
    socket.terminate();
  }
  try { await connect(); await connect(); }
  finally { await new Promise(resolve => io.close(resolve)); }
});
