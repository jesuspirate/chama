import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { shouldIgnoreGlobalEnter } from "./hooks/useDesktopNavigationShortcuts.js";
import { useFederationCommands } from "./hooks/useFederationCommands.js";
import { setLocalStorageUserScope } from "../storage/user-scope.js";

const storage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  },
});
setLocalStorageUserScope("ui-lifecycle-test");

// ── 1. Desktop Enter shortcut exemptions (M15) ───────────────────────────────
{
  const makeEl = (tagName: string, extra: Record<string, unknown> = {}) => ({
    tagName,
    getAttribute: (name: string) => (extra.attrs as Record<string, string> | undefined)?.[name] ?? null,
    closest: (sel: string) => (extra.closestMatch && sel.includes(String(extra.closestMatch)) ? {} : null),
    ...extra,
  }) as unknown as EventTarget;

  for (const tag of ["BUTTON", "A", "SELECT", "SUMMARY", "TEXTAREA"]) {
    assert.equal(shouldIgnoreGlobalEnter(makeEl(tag)), true, `${tag} must be exempt from global Enter`);
  }
  for (const type of ["checkbox", "radio", "button", "submit", "reset", "file"]) {
    assert.equal(shouldIgnoreGlobalEnter(makeEl("INPUT", { type })), true, `INPUT[type=${type}] must be exempt`);
  }
  assert.equal(shouldIgnoreGlobalEnter(makeEl("DIV", { attrs: { role: "button" } })), true, "role=button exempt");
  assert.equal(shouldIgnoreGlobalEnter(makeEl("SPAN", { closestMatch: "button" })), true, "child inside button exempt");
  assert.equal(shouldIgnoreGlobalEnter(makeEl("DIV", { isContentEditable: true })), true, "contentEditable exempt");
  assert.equal(shouldIgnoreGlobalEnter(makeEl("INPUT", { type: "text" })), false, "text input keeps Enter shortcut");
  assert.equal(shouldIgnoreGlobalEnter(makeEl("DIV")), false, "plain container keeps Enter shortcut");
  console.log("PASS M15: desktop global Enter shortcut exempts interactive controls");
}

// ── 2. Custom invite paste safety (H14) ──────────────────────────────────────
{
  const makeHarness = (overrides: {
    activeCommitmentCount?: number;
    federationId?: string | null;
    switchImpl?: (invite: string, opts?: { persistCustom?: boolean }) => Promise<void>;
    initImpl?: (invite: string, opts?: { persistCustom?: boolean }) => Promise<void>;
  } = {}) => {
    const events: string[] = [];
    const toasts: { message: unknown; type: string }[] = [];
    let destroyConfirm: Record<string, unknown> | null = null;
    const commands = useFederationCommands({
      fedimint: { federationId: overrides.federationId ?? "fed_current", balanceMsats: 0 } as any,
      activeCommitmentCount: overrides.activeCommitmentCount ?? 0,
      actions: {
        setCommunity: () => {},
        setCustomInvite: (inv: string) => events.push(`setCustomInvite:${inv}`),
        switchFederation: async (inv: string, opts?: { persistCustom?: boolean }) => {
          events.push(`switch:${inv}:persist=${String(opts?.persistCustom)}`);
          if (overrides.switchImpl) await overrides.switchImpl(inv, opts);
        },
        initFedimint: async (inv: string, opts?: { persistCustom?: boolean }) => {
          events.push(`init:${inv}:persist=${String(opts?.persistCustom)}`);
          if (overrides.initImpl) await overrides.initImpl(inv, opts);
        },
      } as any,
      setToast: (t) => toasts.push(t),
      setBrowseCommunity: () => {},
      setPendingDestroyConfirm: (p) => { destroyConfirm = p as any; },
    });
    return { commands, events, toasts, getDestroyConfirm: () => destroyConfirm };
  };

  // Blocked while live trades exist
  {
    const h = makeHarness({ activeCommitmentCount: 2 });
    await h.commands.handlePasteCustomInvite("fed11qvalidinvite");
    assert.deepEqual(h.events, [], "no switch or custom-invite write while commitments are active");
    assert.equal(h.toasts[0]?.type, "error");
  }

  // Catches SWITCH_REFUSED_NONZERO_BALANCE without persisting failed invite
  {
    const h = makeHarness({
      switchImpl: async () => {
        throw Object.assign(new Error("nonzero"), {
          code: "SWITCH_REFUSED_NONZERO_BALANCE",
          balanceMsats: 50_000,
          previousActiveInvite: "fed11qprev",
        });
      },
    });
    await h.commands.handlePasteCustomInvite("fed11qnewinvite");
    assert.deepEqual(h.events, ["switch:fed11qnewinvite:persist=false"], "failed switch must not persist custom invite");
    assert.equal(h.getDestroyConfirm()?.balanceMsats, 50_000);
    assert.equal(h.getDestroyConfirm()?.activeInvite, "fed11qprev");
  }

  // Persists custom invite ONLY after switch succeeds
  {
    const h = makeHarness();
    await h.commands.handlePasteCustomInvite("fed11qgoodinvite");
    assert.deepEqual(
      h.events,
      ["switch:fed11qgoodinvite:persist=false", "setCustomInvite:fed11qgoodinvite"],
      "custom invite is persisted strictly after switch succeeds",
    );
    assert.equal(h.toasts.at(-1)?.type, "success");
  }
  console.log("PASS H14: handlePasteCustomInvite guards active trades, nonzero-balance refusal, and post-success persistence");
}

// ── 3. Pending confirmation replacement settles previous promise (H12) ───────
{
  let firstResolved = false;
  let secondResolved = false;
  let state: { id: string; resolve: () => void } | null = null;
  const setPending = (next: typeof state) => {
    const prev = state;
    if (prev && prev !== next) prev.resolve();
    state = next;
  };
  const p1 = new Promise<void>((resolve) => setPending({ id: "first", resolve: () => { firstResolved = true; resolve(); } }));
  const p2 = new Promise<void>((resolve) => setPending({ id: "second", resolve: () => { secondResolved = true; resolve(); } }));
  await p1;
  assert.equal(firstResolved, true, "replacing a pending confirmation settles the previous promise");
  assert.equal(secondResolved, false, "new confirmation remains pending");
  setPending(null);
  await p2;
  assert.equal(secondResolved, true, "clearing confirmation (e.g. withdrawEcash/sign-out) settles the active promise");

  const appSrc = fs.readFileSync(path.resolve("src/ui/App.tsx"), "utf8");
  assert.match(appSrc, /if \(prev && prev !== next\) prev\.resolve\(\);/, "App.tsx settles replaced/cleared pending confirmations");
  console.log("PASS H12: pending confirmation promise replacement and clear never hang callers");
}

// ── 4. QRScanner resumes scanning when switching back to Camera (H13) ────────
{
  const qrSrc = fs.readFileSync(path.resolve("src/ui/QRScanner.tsx"), "utf8");
  assert.match(qrSrc, /streamRef\.current = stream;\s*setScanning\(true\);/, "QRScanner enables scanning on stream attach");
  assert.match(qrSrc, /setError\(null\);\s*setScanning\(true\);\s*setPasteMode\(false\);/, "QRScanner re-enables scanning when toggling back to Camera");
  console.log("PASS H13: QRScanner re-arms scanning when switching back from paste mode");
}

// ── 5. android-release.sh rejects forged clearsigned .asc payload (H15) ──────
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chama-gpg-verify-test-"));
  try {
    const shaFile = path.join(tmpDir, "app-release.apk.sha256");
    const ascFile = `${shaFile}.asc`;
    const shaLine = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  app-release.apk";
    fs.writeFileSync(shaFile, `${shaLine}\n`, "utf8");
    // Forged clearsigned wrapper whose plaintext matches SHA_FILE verbatim, with fake signature
    fs.writeFileSync(
      ascFile,
      [
        "-----BEGIN PGP SIGNED MESSAGE-----",
        "Hash: SHA256",
        "",
        shaLine,
        "-----BEGIN PGP SIGNATURE-----",
        "iQIzBAEBCAAdFiEEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE",
        "-----END PGP SIGNATURE-----",
        "",
      ].join("\n"),
      "utf8",
    );
    const scriptSrc = fs.readFileSync(path.resolve("scripts/android-release.sh"), "utf8");
    const fnMatch = scriptSrc.match(/verify_checksum_signature\(\) \{[\s\S]*?\n\}/);
    assert(fnMatch, "verify_checksum_signature function found in scripts/android-release.sh");
    let rejected = false;
    try {
      execFileSync(
        "bash",
        ["-c", `${fnMatch[0]}\nSHA_FILE="$1"\nASC_FILE="$2"\nverify_checksum_signature`, "--", shaFile, ascFile],
        { stdio: "pipe" },
      );
    } catch {
      rejected = true;
    }
    assert.equal(rejected, true, "forged clearsigned .asc must fail verify_checksum_signature");
    console.log("PASS H15: android-release.sh rejects forged clearsigned .asc checksum files");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
