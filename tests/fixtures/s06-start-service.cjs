require("ts-node/register/transpile-only");
process.on("message", message => {
  if (message === "stop") {
    process.emit("SIGTERM");
    if (process.connected) process.disconnect();
  }
});
require(process.argv[2]);
