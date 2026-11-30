#!/usr/bin/env node
// Refuse an Android APK that carries Google Play services, Firebase or ML Kit.
//
// Zapstore labels a release "Google services" from the APK itself: the class
// definitions in its dex files and the component/meta-data names in its
// manifest. Any library can bring those back transitively, so the release
// scripts run this on the built APK before anything is signed or published.
//
// Usage: node scripts/check-no-google-services.mjs path/to/app-release.apk
// Exit 0 = clean, 1 = Google code found (each finding printed), 2 = unreadable.
import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { fileURLToPath } from "node:url";

// Class descriptor prefixes (dex) and dotted names (manifest) that mean Google services.
const CLASS_PREFIXES = [
  "Lcom/google/android/gms/",
  "Lcom/google/firebase/",
  "Lcom/google/mlkit/",
  "Lcom/google/android/datatransport/",
  "Lcom/google/android/play/core/",
  "Lcom/google/android/odml/",
];
const MANIFEST_PATTERNS = [
  /com\.google\.android\.gms\./,
  /com\.google\.firebase\./,
  /com\.google\.mlkit\./,
  /com\.google\.android\.c2dm\./,
  /com\.google\.android\.datatransport\./,
  /com\.google\.android\.play\.core\./,
  /^firebase_/,
  /firebaseinitprovider$/i,
  /mlkitinitprovider$/i,
];
const FILE_PATTERNS = [
  /(^|\/)(firebase|play-services|transport)-[^/]*\.properties$/,
  /(^|\/)libbarhopper[^/]*\.so$/,
  /(^|\/)mlkit[^/]*\//,
];

/** Minimal zip reader: stored and deflated entries, no zip64 (APKs are far below 4 GiB). */
export function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a zip file (no end of central directory)");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("corrupt central directory");
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    entries.push({
      name,
      read() {
        if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error(`corrupt local header for ${name}`);
        const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
        const raw = buf.subarray(start, start + size);
        if (method === 0) return raw;
        if (method === 8) return inflateRawSync(raw);
        throw new Error(`unsupported compression ${method} for ${name}`);
      },
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function uleb(buf, off) {
  let result = 0, shift = 0, b;
  do { b = buf[off++]; result |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
  return [result >>> 0, off];
}

/** Descriptors of every class DEFINED in a dex file (references alone are not counted). */
export function dexClassDescriptors(dex) {
  if (dex.toString("latin1", 0, 4) !== "dex\n") throw new Error("not a dex file");
  const stringIdsOff = dex.readUInt32LE(0x3c);
  const typeIdsOff = dex.readUInt32LE(0x44);
  const classDefsSize = dex.readUInt32LE(0x60), classDefsOff = dex.readUInt32LE(0x64);
  const out = [];
  for (let i = 0; i < classDefsSize; i++) {
    const typeIdx = dex.readUInt32LE(classDefsOff + i * 32);
    const stringIdx = dex.readUInt32LE(typeIdsOff + typeIdx * 4);
    const [len, start] = uleb(dex, dex.readUInt32LE(stringIdsOff + stringIdx * 4));
    // Class descriptors are ASCII in practice; MUTF-8 decoding is unnecessary here.
    out.push(dex.toString("latin1", start, start + len));
  }
  return out;
}

/** Every string in a binary AndroidManifest.xml's string pool. */
export function axmlStrings(axml) {
  if (axml.readUInt16LE(0) !== 0x0003) throw new Error("not a binary XML file");
  const pool = 8;
  if (axml.readUInt16LE(pool) !== 0x0001) throw new Error("binary XML without a string pool");
  const headerSize = axml.readUInt16LE(pool + 2);
  const count = axml.readUInt32LE(pool + 8);
  const utf8 = (axml.readUInt32LE(pool + 16) & 0x100) !== 0;
  const stringsStart = pool + axml.readUInt32LE(pool + 20);
  const out = [];
  for (let i = 0; i < count; i++) {
    let off = stringsStart + axml.readUInt32LE(pool + headerSize + i * 4);
    if (utf8) {
      off += axml[off] & 0x80 ? 2 : 1; // UTF-16 length
      let len = axml[off++];
      if (len & 0x80) len = ((len & 0x7f) << 8) | axml[off++];
      out.push(axml.toString("utf8", off, off + len));
    } else {
      let len = axml.readUInt16LE(off); off += 2;
      if (len & 0x8000) { len = ((len & 0x7fff) << 16) | axml.readUInt16LE(off); off += 2; }
      out.push(axml.toString("utf16le", off, off + len * 2));
    }
  }
  return out;
}

/** Findings for one APK buffer; an empty list means no Google services code. */
export function findGoogleServices(apk) {
  const findings = [];
  let dexCount = 0, sawManifest = false;
  for (const entry of readZip(apk)) {
    if (FILE_PATTERNS.some(re => re.test(entry.name))) findings.push(`file ${entry.name}`);
    if (/^classes\d*\.dex$/.test(entry.name)) {
      dexCount++;
      const hits = dexClassDescriptors(entry.read()).filter(d => CLASS_PREFIXES.some(prefix => d.startsWith(prefix)));
      if (hits.length) findings.push(`${entry.name}: ${hits.length} Google classes, e.g. ${hits.slice(0, 3).join(", ")}`);
    } else if (entry.name === "AndroidManifest.xml") {
      sawManifest = true;
      for (const s of new Set(axmlStrings(entry.read()))) {
        if (MANIFEST_PATTERNS.some(re => re.test(s))) findings.push(`AndroidManifest.xml: ${s}`);
      }
    }
  }
  if (!dexCount || !sawManifest) throw new Error("APK has no dex files or no AndroidManifest.xml");
  return findings;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const path = process.argv[2];
  if (!path) { console.error("usage: check-no-google-services.mjs <apk>"); process.exit(2); }
  let findings;
  try { findings = findGoogleServices(readFileSync(path)); }
  catch (e) { console.error(`❌ Could not inspect ${path}: ${e.message}`); process.exit(2); }
  if (findings.length) {
    console.error(`❌ ${path} carries Google Play services, Firebase or ML Kit code (Zapstore would label it "Google services"):`);
    for (const f of findings) console.error(`   ${f}`);
    console.error("   Find the dependency that brings it in (./gradlew :app:dependencies) and remove it before publishing.");
    process.exit(1);
  }
  console.log("✓ No Google Play services, Firebase or ML Kit code in the APK.");
}
