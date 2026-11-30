// The Android app ships no Google Play services, Firebase or ML Kit code (Zapstore
// labels such APKs "Google services"). CI has no Android SDK, so these checks read
// the build files and native sources; scripts/check-no-google-services.mjs checks
// the built APK itself in the release scripts.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const GOOGLE = /com\.google\.(android\.gms|firebase|mlkit|gms)|google-services|firebase|mlkit|play-services/i;

for (const file of ["android/build.gradle", "android/app/build.gradle", "android/app/capacitor.build.gradle", "android/capacitor.settings.gradle", "android/app/src/main/AndroidManifest.xml"]) {
  assert.doesNotMatch(read(file), GOOGLE, `${file} must not bring in Google services`);
}

const pkg = JSON.parse(read("package.json")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
  assert.doesNotMatch(name, /mlkit|firebase|push-notifications|google/i, `${name} brings Google services into the APK`);
}

const javaDir = new URL("../../android/app/src/main/java/app/chama/market/", import.meta.url);
for (const file of readdirSync(javaDir)) {
  const source = readFileSync(new URL(file, javaDir), "utf8");
  assert.doesNotMatch(source, /^import\s+(static\s+)?com\.google\./m, `${file} imports Google code`);
}
assert.ok(!readdirSync(javaDir).includes("ChamaFcmService.java"), "the Firebase receiver is gone");

const plugin = read("android/app/src/main/java/app/chama/market/ChamaPushPlugin.java");
const store = read("android/app/src/main/java/app/chama/market/ChamaPushStore.java");

// UnifiedPush is the only lane; a missing distributor says so without mentioning Firebase.
assert.match(plugin, /private String lane\(\) \{\s*return UnifiedPush\.getDistributors\(getContext\(\)\)\.isEmpty\(\) \? "unavailable" : "unifiedpush";/);
assert.doesNotMatch(plugin, /"fcm"/);

// Upgrade from a Firebase build: retire the dead registration on plugin load, before anything else.
assert.match(plugin, /public void load\(\) \{\s*ChamaPushStore\.retireFcm\(getContext\(\)\);/);
assert.match(plugin, /result\.put\("movedFromGoogle", ChamaPushStore\.prefs\(getContext\(\)\)\.getBoolean\("movedFromGoogle", false\)\);/);
const retire = store.slice(store.indexOf("static synchronized void retireFcm"), store.indexOf("static void retry"));
assert.match(retire, /if \(!"fcm"\.equals\(p\.getString\("lane", ""\)\)\) return;/, "only phones on the Firebase lane are touched");
assert.match(retire, /send\(c, "unregister", endpoint, p\.getString\("tags", "\[\]"\)\)/, "the alert server is told to forget the token and every tag");
assert.ok(retire.indexOf('send(c, "unregister"') < retire.indexOf(".clear()"), "unregister reads the endpoint and tags before they are cleared");
assert.match(retire, /putString\("alertLog", log\)/, "the device's alert log survives");
assert.match(retire, /putBoolean\("movedFromGoogle", wasOn \|\| p\.getBoolean\("movedFromGoogle", false\)\)/, "the notice shows only when alerts were on");
assert.doesNotMatch(retire, /putBoolean\("enabled", true\)|putString\("lane"/, "alerts stay off until the user turns them on again");

// The notice survives turning alerts off and ends once a UnifiedPush endpoint registers.
const disable = store.slice(store.indexOf("static synchronized void disable"), store.indexOf("static synchronized void retireFcm"));
assert.match(disable, /putBoolean\("movedFromGoogle", moved\)/);
const endpoint = store.slice(store.indexOf("static synchronized void endpoint"), store.indexOf("static synchronized void tags"));
assert.match(endpoint, /putString\("endpoint", next\)\.remove\("movedFromGoogle"\)/);

// The Me screen turns the switch off on a moved phone, except while the user is enabling.
const me = read("src/ui/screens/MeScreen.tsx");
assert.match(me, /if \(status\?\.movedFromGoogle && !enablingRef\.current && backgroundPushEnabled\(\)\) \{\s*setOn\(false\);\s*void disableBackgroundPush\(\);/);
assert.match(me, /nativeStatus\?\.movedFromGoogle && !on \? t\("me\.bgPushMovedFromGoogle"\)/);
assert.doesNotMatch(me, /bgPushFcm|lane === "fcm"/);

console.log("google-free: no Google services in the Android build; Firebase phones are moved to UnifiedPush");
