import { createHash, createPublicKey, verify } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

const [installer, notesFile] = process.argv.slice(2);
if (!installer) throw new Error("Usage: npm run release:manifest -- <installer.exe> [release-notes.md]");

const config = JSON.parse(await readFile(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
const version = config.version;
const filename = basename(installer);
if (filename !== `MarkDownly_${version}_x64-setup.exe`) {
  throw new Error(`Expected the MarkDownly Windows x64 installer for version ${version}.`);
}
const signature = (await readFile(installer + ".sig", "utf8")).trim();
const [, encodedKey] = Buffer.from(config.plugins.updater.pubkey, "base64").toString().split(/\r?\n/);
const [, encodedSignature, comment, encodedCommentSignature] = Buffer.from(signature, "base64").toString().split(/\r?\n/);
const key = Buffer.from(encodedKey, "base64");
const signed = Buffer.from(encodedSignature, "base64");
if (key.length !== 42 || signed.length !== 74 || !signed.subarray(2, 10).equals(key.subarray(2, 10)) ||
    signed.subarray(0, 2).toString() !== "ED" || !comment.startsWith("trusted comment: ")) {
  throw new Error("The installer signature does not match the embedded update key.");
}
const publicKey = createPublicKey({
  key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), key.subarray(10)]),
  format: "der",
  type: "spki",
});
const digest = createHash("blake2b512").update(await readFile(installer)).digest();
const signatureBytes = signed.subarray(10);
const trusted = Buffer.concat([signatureBytes, Buffer.from(comment.slice(17))]);
if (!verify(null, digest, publicKey, signatureBytes) ||
    !verify(null, trusted, publicKey, Buffer.from(encodedCommentSignature, "base64"))) {
  throw new Error("The update signature could not be verified.");
}

const releaseBase = config.plugins.updater.endpoints[0].replace(/\/latest\/download\/latest\.json$/, "");
const manifest = {
  version,
  notes: notesFile ? (await readFile(notesFile, "utf8")).trim() : "",
  platforms: {
    "windows-x86_64": {
      url: `${releaseBase}/download/v${version}/${encodeURIComponent(filename)}`,
      signature,
    },
  },
};
const destination = join(dirname(installer), "latest.json");
await writeFile(destination, JSON.stringify(manifest, null, 2) + "\n");
console.log("Verified signature and wrote " + destination);
