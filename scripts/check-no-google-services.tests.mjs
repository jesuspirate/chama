// Tests for the APK guard against Google Play services, Firebase and ML Kit.
// Builds tiny synthetic APKs (zip + dex + binary manifest) so CI needs no Android SDK.
import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync, crc32 } from "node:zlib";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { findGoogleServices, dexClassDescriptors, axmlStrings } from "./check-no-google-services.mjs";

const SCRIPT = fileURLToPath(new URL("./check-no-google-services.mjs", import.meta.url));

function uleb(n) { const out = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n); return out; }

/** A dex whose class_defs define `defined`; `referenced` strings exist but define nothing. */
function dex(defined, referenced = []) {
  const strings = [...defined, ...referenced];
  const header = 0x70;
  const stringIdsOff = header, typeIdsOff = stringIdsOff + strings.length * 4;
  const classDefsOff = typeIdsOff + strings.length * 4;
  let dataOff = classDefsOff + defined.length * 32;
  const data = [], stringOffsets = [];
  for (const s of strings) {
    stringOffsets.push(dataOff + data.length);
    data.push(...uleb(s.length), ...Buffer.from(s, "latin1"), 0);
  }
  const buf = Buffer.alloc(dataOff + data.length);
  buf.write("dex\n035\0", 0, "latin1");
  buf.writeUInt32LE(strings.length, 0x38); buf.writeUInt32LE(stringIdsOff, 0x3c);
  buf.writeUInt32LE(strings.length, 0x40); buf.writeUInt32LE(typeIdsOff, 0x44);
  buf.writeUInt32LE(defined.length, 0x60); buf.writeUInt32LE(classDefsOff, 0x64);
  strings.forEach((_, i) => { buf.writeUInt32LE(stringOffsets[i], stringIdsOff + i * 4); buf.writeUInt32LE(i, typeIdsOff + i * 4); });
  defined.forEach((_, i) => buf.writeUInt32LE(i, classDefsOff + i * 32));
  Buffer.from(data).copy(buf, dataOff);
  return buf;
}

/** A binary AndroidManifest.xml holding only a string pool. */
function axml(strings, utf8 = false) {
  const encoded = strings.map(s => {
    if (utf8) { const b = Buffer.from(s, "utf8"); return Buffer.concat([Buffer.from([s.length, b.length]), b, Buffer.from([0])]); }
    const len = Buffer.alloc(2); len.writeUInt16LE(s.length);
    return Buffer.concat([len, Buffer.from(s, "utf16le"), Buffer.alloc(2)]);
  });
  const poolHeader = 28, offsetsLen = strings.length * 4;
  const stringsStart = poolHeader + offsetsLen;
  const body = Buffer.concat(encoded);
  const pool = Buffer.alloc(stringsStart + body.length);
  pool.writeUInt16LE(0x0001, 0); pool.writeUInt16LE(poolHeader, 2); pool.writeUInt32LE(pool.length, 4);
  pool.writeUInt32LE(strings.length, 8); pool.writeUInt32LE(utf8 ? 0x100 : 0, 16); pool.writeUInt32LE(stringsStart, 20);
  let off = 0;
  encoded.forEach((e, i) => { pool.writeUInt32LE(off, poolHeader + i * 4); off += e.length; });
  body.copy(pool, stringsStart);
  const head = Buffer.alloc(8);
  head.writeUInt16LE(0x0003, 0); head.writeUInt16LE(8, 2); head.writeUInt32LE(8 + pool.length, 4);
  return Buffer.concat([head, pool]);
}

/** A zip with each entry deflated (method 8) unless `stored` names it. */
function zip(files, stored = []) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const method = stored.includes(name) ? 0 : 8;
    const data = method ? deflateRawSync(content) : content;
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(content), 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(content), 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data); centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(Object.keys(files).length, 8); eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const CLEAN_MANIFEST = ["manifest", "app.chama.market", "app.chama.market.ChamaUnifiedPushService", "org.unifiedpush.android.connector.PUSH_EVENT", "android.permission.CAMERA"];
const CLEAN_CLASSES = ["Lapp/chama/market/MainActivity;", "Lorg/unifiedpush/android/connector/UnifiedPush;", "Lcom/google/common/util/concurrent/ListenableFuture;", "Lcom/google/gson/Gson;"];

test("dex reader returns only class definitions", () => {
  assert.deepEqual(dexClassDescriptors(dex(["La/B;"], ["Lcom/google/firebase/FirebaseApp;"])), ["La/B;"]);
});

test("manifest reader handles UTF-16 and UTF-8 string pools", () => {
  assert.deepEqual(axmlStrings(axml(CLEAN_MANIFEST)), CLEAN_MANIFEST);
  assert.deepEqual(axmlStrings(axml(CLEAN_MANIFEST, true)), CLEAN_MANIFEST);
});

test("a Google-free APK passes, including Guava, Gson and guarded string references", () => {
  const apk = zip({ "AndroidManifest.xml": axml(CLEAN_MANIFEST), "classes.dex": dex(CLEAN_CLASSES, ["Lcom/google/android/gms/common/GoogleApiAvailability;"]), "classes2.dex": dex(["Lx/Y;"]) }, ["classes2.dex"]);
  assert.deepEqual(findGoogleServices(apk), []);
});

test("Play services, Firebase, ML Kit and datatransport classes are refused in any dex", () => {
  for (const cls of ["Lcom/google/android/gms/common/GoogleApiAvailabilityLight;", "Lcom/google/firebase/messaging/FirebaseMessaging;", "Lcom/google/mlkit/vision/barcode/BarcodeScanning;", "Lcom/google/android/datatransport/cct/CctBackendFactory;"]) {
    const findings = findGoogleServices(zip({ "AndroidManifest.xml": axml(CLEAN_MANIFEST), "classes.dex": dex(CLEAN_CLASSES), "classes3.dex": dex([cls]) }));
    assert.equal(findings.length, 1, cls);
    assert.match(findings[0], /^classes3\.dex: 1 Google classes/);
  }
});

test("Firebase and ML Kit manifest entries are refused", () => {
  for (const s of ["com.google.firebase.MESSAGING_EVENT", "com.google.android.c2dm.intent.RECEIVE", "firebase_messaging_auto_init_enabled", "app.chama.market.firebaseinitprovider", "com.google.android.gms.version", "com.google.mlkit.common.internal.MlKitInitProvider"]) {
    const findings = findGoogleServices(zip({ "AndroidManifest.xml": axml([...CLEAN_MANIFEST, s], true), "classes.dex": dex(CLEAN_CLASSES) }));
    assert.deepEqual(findings, [`AndroidManifest.xml: ${s}`]);
  }
});

test("Google library marker files and the ML Kit barcode engine are refused", () => {
  for (const name of ["play-services-basement.properties", "firebase-encoders.properties", "transport-runtime.properties", "lib/arm64-v8a/libbarhopper_v3.so", "assets/mlkit_barcode_models/x.tflite"]) {
    const findings = findGoogleServices(zip({ "AndroidManifest.xml": axml(CLEAN_MANIFEST), "classes.dex": dex(CLEAN_CLASSES), [name]: Buffer.from("x") }));
    assert.deepEqual(findings, [`file ${name}`]);
  }
});

test("an APK without dex or manifest is an error, not a pass", () => {
  assert.throws(() => findGoogleServices(zip({ "AndroidManifest.xml": axml(CLEAN_MANIFEST) })), /no dex files/);
  assert.throws(() => findGoogleServices(zip({ "classes.dex": dex(CLEAN_CLASSES) })), /no AndroidManifest/);
  assert.throws(() => findGoogleServices(Buffer.from("not a zip")), /not a zip/);
});

test("the command exits 0 clean, 1 on Google code, 2 when unreadable", () => {
  const dir = mkdtempSync(join(tmpdir(), "chama-apk-"));
  const clean = join(dir, "clean.apk"), dirty = join(dir, "dirty.apk"), broken = join(dir, "broken.apk");
  writeFileSync(clean, zip({ "AndroidManifest.xml": axml(CLEAN_MANIFEST), "classes.dex": dex(CLEAN_CLASSES) }));
  writeFileSync(dirty, zip({ "AndroidManifest.xml": axml(CLEAN_MANIFEST), "classes.dex": dex([...CLEAN_CLASSES, "Lcom/google/firebase/FirebaseApp;"]) }));
  writeFileSync(broken, "nope");
  const run = file => spawnSync(process.execPath, [SCRIPT, file], { encoding: "utf8" });
  assert.equal(run(clean).status, 0);
  const d = run(dirty);
  assert.equal(d.status, 1);
  assert.match(d.stderr, /Lcom\/google\/firebase\/FirebaseApp;/);
  assert.equal(run(broken).status, 2);
  assert.equal(spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" }).status, 2);
});
