// AES-256-GCM. The key is supplied by the operator's secret manager.
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const crypto = require("node:crypto");
const { pipeline } = require("node:stream/promises");
const MAGIC = Buffer.from("CABU01");

async function transform(mode, source, destination, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error("Clé AES de 32 octets requise.");
  const temp = destination + ".partial-" + crypto.randomUUID();
  try {
    if (mode === "encrypt") {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(MAGIC);
      await fsp.writeFile(temp, Buffer.concat([MAGIC, iv]), { flag: "wx", mode: 0o600 });
      await pipeline(fs.createReadStream(source), cipher, fs.createWriteStream(temp, { flags: "a", mode: 0o600 }));
      await fsp.appendFile(temp, cipher.getAuthTag());
    } else if (mode === "decrypt") {
      const file = await fsp.open(source, "r");
      let header, tag, size;
      try {
        size = (await file.stat()).size;
        if (size < MAGIC.length + 12 + 16) throw new Error("Archive incomplète.");
        header = Buffer.alloc(MAGIC.length + 12); tag = Buffer.alloc(16);
        await file.read(header, 0, header.length, 0);
        await file.read(tag, 0, 16, size - 16);
      } finally { await file.close(); }
      if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("Format invalide.");
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, header.subarray(MAGIC.length));
      decipher.setAAD(MAGIC); decipher.setAuthTag(tag);
      const input = size === header.length + 16 ? require("node:stream").Readable.from([]) :
        fs.createReadStream(source, { start: header.length, end: size - 17 });
      await pipeline(input, decipher,
        fs.createWriteStream(temp, { flags: "wx", mode: 0o600 }));
    } else throw new Error("Mode invalide.");
    // Never overwrite an existing backup or restore file.
    await fsp.copyFile(temp, destination, fs.constants.COPYFILE_EXCL);
  } finally { await fsp.rm(temp, { force: true }); }
}

async function sha256(file) {
  const digest = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
  return digest.digest("hex");
}
module.exports = { transform, sha256 };
if (require.main === module) {
  (async () => {
    const [mode, source, destination] = process.argv.slice(2);
    if (mode === "sha256" && source && !destination) return console.log(await sha256(source));
    if (!["encrypt", "decrypt"].includes(mode) || !source || !destination) throw new Error("Arguments invalides.");
    const encoded = process.env.S06_BACKUP_KEY_BASE64 || "";
    const key = Buffer.from(encoded, "base64");
    if (key.toString("base64") !== encoded) throw new Error("Format de clé invalide.");
    await transform(mode, source, destination, key);
  })().catch(() => { console.error("Opération refusée ou fichier invalide."); process.exitCode = 1; });
}
