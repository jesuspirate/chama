import assert from "node:assert/strict";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { EscrowStatus, type EscrowState } from "../escrow-engine/types.js";
import {
  getStrictScopedStorageItem,
  removeStrictScopedStorageItem,
  scopedStorageKey,
  setLocalStorageUserScope,
  setStrictScopedStorageItem,
} from "../storage/user-scope.js";
import {
  ECASH_EXPORT_KEY,
  assertEcashExportWritable,
  getEcashExport,
  stashEcashExport,
} from "./ecash-exports.js";
import {
  PAYOUT_JOURNAL_KEY,
  assertPayoutJournalReadable,
  assertPayoutJournalWritable,
  getPayoutRecord,
} from "./payout-journal.js";
import {
  PENDING_NATIVE_LOCKS_KEY,
  assertNativeLockStashWritable,
  drainPendingNativeLocks,
  getPendingNativeLock,
  stashNativeLockIntent,
  upgradeNativeLockToSpent,
} from "../fedimint/pending-native-locks.js";
import {
  PENDING_REDEMPTIONS_KEY,
  stashPendingRedemption,
} from "../fedimint/pending-redemptions.js";
import {
  PENDING_FUNDINGS_KEY,
  assertNoPendingFunding,
  clearAllPendingFundings,
  clearPendingFunding,
  drainPendingFundings,
  listPendingFundings,
  markPendingFundingPublishAttempted,
  stashPendingFunding,
} from "../fedimint/pending-fundings.js";
import { runFediFundAndLock } from "./fedi-fund-and-lock.js";
import { runRecoveryPayout } from "./balance-recovery.js";
import { LN_PAY_REFUNDED, LN_PAY_SUBMIT_FAILED } from "./ln-pay-codes.js";
import { memoryWithheldShareStore, type WithheldShareStore } from "../escrow-engine/withheld-share-store.js";

const store = new Map<string, string>();
let throwOnGet: ((key: string) => boolean) | null = null;

Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem(key: string) {
      if (throwOnGet?.(key)) throw new Error("SecurityError: storage read blocked");
      return store.has(key) ? store.get(key)! : null;
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
    removeItem(key: string) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
  },
});

const sha = (s: string) => bytesToHex(sha256(new TextEncoder().encode(s)));

// 1. Strict scoped storage never touches quarantined unscoped legacy keys when scope is null.
{
  store.clear();
  store.set("chama_legacy_money", "legacy_bearer_secret");
  setLocalStorageUserScope(null);
  assert.equal(getStrictScopedStorageItem("chama_legacy_money"), null);
  assert.throws(() => setStrictScopedStorageItem("chama_legacy_money", "overwrite"), /Sign in/);
  removeStrictScopedStorageItem("chama_legacy_money");
  assert.equal(store.get("chama_legacy_money"), "legacy_bearer_secret", "quarantined legacy key stays intact");
}

// 2. ecash-exports uses strict scoped storage, refuses corrupt bearer copies, and probes _probe.
{
  store.clear();
  store.set(ECASH_EXPORT_KEY, JSON.stringify({ notes: "legacy_oob", amountMsats: 50_000, createdAt: 1 }));
  setLocalStorageUserScope("alice");
  assert.equal(getEcashExport(), null, "new identity must not claim unscoped legacy ecash export");
  assert.equal(assertEcashExportWritable(), null);
  assert.ok(store.has(ECASH_EXPORT_KEY), "writability probe must not delete quarantined legacy export");
  assert.equal(store.has(scopedStorageKey(`${ECASH_EXPORT_KEY}_probe`)), false, "probe key cleaned up");

  // Corrupt existing value must throw fail-closed and remain untouched on disk.
  const corrupt = "{corrupt-bearer-json";
  store.set(scopedStorageKey(ECASH_EXPORT_KEY), corrupt);
  assert.throws(() => assertEcashExportWritable(), /can't be read/);
  assert.equal(store.get(scopedStorageKey(ECASH_EXPORT_KEY)), corrupt, "corrupt bearer copy must not be overwritten");

  // Clean write & read works under active scope.
  store.delete(scopedStorageKey(ECASH_EXPORT_KEY));
  stashEcashExport({ notes: "alice_oob", amountMsats: 25_000 });
  assert.equal(getEcashExport()?.notes, "alice_oob");
}

// 3. payout-journal fails closed on storage read errors and preserves quarantined legacy records.
{
  store.clear();
  store.set(PAYOUT_JOURNAL_KEY, JSON.stringify({ legacy: { escrowId: "legacy", status: "settled", createdAt: 1 } }));
  setLocalStorageUserScope("alice");
  assert.equal(getPayoutRecord("legacy"), null, "payout journal must not inherit unscoped legacy records");
  assertPayoutJournalReadable();
  assertPayoutJournalWritable();
  assert.ok(store.has(PAYOUT_JOURNAL_KEY), "legacy payout journal remains quarantined");

  throwOnGet = (k) => k === scopedStorageKey(PAYOUT_JOURNAL_KEY);
  try {
    assert.throws(() => assertPayoutJournalReadable(), /SecurityError/);
    assert.throws(() => assertPayoutJournalWritable(), /SecurityError/);
  } finally {
    throwOnGet = null;
  }
}

// 4. pending-native-locks & pending-redemptions refuse to overwrite corrupt stashes,
//    and drainPendingNativeLocks invokes onSettled to retire durable money-publish entries.
{
  store.clear();
  setLocalStorageUserScope("alice");
  const corruptLock = "{corrupt-native-locks";
  store.set(scopedStorageKey(PENDING_NATIVE_LOCKS_KEY), corruptLock);
  assert.throws(() => assertNativeLockStashWritable());
  assert.throws(() => stashNativeLockIntent({ escrowId: "e1", amountMsats: 10_000, federationId: "fed1" }));
  assert.equal(store.get(scopedStorageKey(PENDING_NATIVE_LOCKS_KEY)), corruptLock);

  const corruptRedeem = "[not-a-map]";
  store.set(scopedStorageKey(PENDING_REDEMPTIONS_KEY), corruptRedeem);
  assert.throws(() => stashPendingRedemption({
    escrowId: "r1", oobNotes: "oob", notesHash: "h", amountMsats: 10_000,
  }));
  assert.equal(store.get(scopedStorageKey(PENDING_REDEMPTIONS_KEY)), corruptRedeem);

  // Boot drain notifies onSettled when an entry commits or re-absorbs.
  store.delete(scopedStorageKey(PENDING_NATIVE_LOCKS_KEY));
  upgradeNativeLockToSpent({
    escrowId: "drain_committed",
    oobNotes: "oob_committed",
    amountMsats: 10_000,
    federationId: "fed1",
  });
  const settledCalls: Array<{ id: string; outcome: string }> = [];
  const summary = await drainPendingNativeLocks({
    loadEscrow: async () => ({ status: EscrowStatus.LOCKED, lock: { notesHash: "hash(oob_committed)" } } as unknown as EscrowState),
    getConnectedRelayCount: () => 2,
    redeemNotes: async () => { throw new Error("must not redeem committed lock"); },
    currentFederationId: () => "fed1",
    hashNotes: async (n) => `hash(${n})`,
    onSettled: (id, outcome) => settledCalls.push({ id, outcome }),
  });
  assert.equal(summary.clearedCommitted, 1);
  assert.deepEqual(settledCalls, [{ id: "drain_committed", outcome: "cleared-committed" }]);
  assert.equal(getPendingNativeLock("drain_committed"), null);
}

// 5. Fedi pending-fundings & runFediFundAndLock never hollow out a live committed LOCK.
{
  store.clear();
  setLocalStorageUserScope("alice");
  const originalWindow = (globalThis as any).window;
  const received: string[] = [];
  (globalThis as any).window = {
    fediInternal: {
      async generateEcash() { return { notes: "x" }; },
      async receiveEcash(ecash: string) { received.push(ecash); return { msats: 50_000 }; },
    },
  };
  try {
    // 5a. publish-attempted + committed LOCK on relay -> cleared WITHOUT calling receiveFediEcash.
    const liveNotes = "fedi-live-escrow-notes";
    stashPendingFunding({ escrowId: "fedi_live", oobNotes: liveNotes, amountMsats: 50_000 });
    markPendingFundingPublishAttempted("fedi_live", sha(liveNotes));
    const s1 = await drainPendingFundings({
      loadEscrow: async () => ({ status: EscrowStatus.LOCKED, lock: { notesHash: sha(liveNotes) } } as unknown as EscrowState),
    });
    assert.equal(s1.clearedCommitted, 1);
    assert.equal(s1.reabsorbed, 0);
    assert.equal(received.length, 0, "committed Fedi LOCK must NEVER be re-absorbed");
    assert.equal(listPendingFundings().length, 0);

    // 5b. publish-attempted + relay absent/unconfirmed -> kept, NEVER re-absorbed.
    const ambigNotes = "fedi-ambig-notes";
    stashPendingFunding({ escrowId: "fedi_ambig", oobNotes: ambigNotes, amountMsats: 50_000 });
    markPendingFundingPublishAttempted("fedi_ambig", sha(ambigNotes));
    const s2 = await drainPendingFundings({
      loadEscrow: async () => ({ status: EscrowStatus.CREATED, lock: { notesHash: null } } as unknown as EscrowState),
    });
    assert.equal(s2.reabsorbed, 0);
    assert.equal(s2.stillPending, 1);
    assert.equal(received.length, 0, "unconfirmed publish-attempted Fedi LOCK must stay kept");
    assert.equal(listPendingFundings().length, 1);

    // 5c. publish-attempted + competing LOCK won -> positively uncommitted -> re-absorb & clear.
    const s3 = await drainPendingFundings({
      loadEscrow: async () => ({ status: EscrowStatus.LOCKED, lock: { notesHash: sha("other-notes") } } as unknown as EscrowState),
    });
    assert.equal(s3.reabsorbed, 1);
    assert.deepEqual(received, [ambigNotes]);
    assert.equal(listPendingFundings().length, 0);

    // 5d. runFediFundAndLock: ambiguous lockAndPublish error when LOCK actually landed -> locked, no re-absorb!
    received.length = 0;
    let cleared = 0;
    let markedPublish = 0;
    const notes = "fedi-timeout-landed";
    const terminal = await runFediFundAndLock({
      escrowId: "fedi_timeout",
      amountMsats: 50_000,
      description: "test",
      onPhase: () => {},
      preflight: async () => {},
      generateEcash: async () => ({ notes }),
      receiveEcash: async (n) => { received.push(n); },
      stashFunding: stashPendingFunding,
      markPublishAttempted: (id, h) => { markedPublish++; markPendingFundingPublishAttempted(id, h); },
      clearFunding: (id) => { cleared++; clearAllPendingFundings(); void id; },
      hashNotes: async (n) => sha(n),
      lockAndPublish: async () => { throw new Error("relay ACK timeout"); },
      loadEscrowState: async () => ({ status: EscrowStatus.LOCKED, lock: { notesHash: sha(notes) } } as unknown as EscrowState),
    });
    assert.equal(markedPublish, 1);
    assert.equal(terminal.kind, "locked", "committed LOCK recovered from relay timeout resolves locked");
    assert.equal(received.length, 0, "must not re-absorb notes of a committed LOCK after relay timeout");
    assert.equal(cleared, 1);

    // 5e. runFediFundAndLock: ambiguous error + relay unreadable -> keeps stash, does NOT re-absorb inline.
    const notes2 = "fedi-timeout-unknown";
    const t2 = await runFediFundAndLock({
      escrowId: "fedi_timeout_unknown",
      amountMsats: 50_000,
      description: "test",
      onPhase: () => {},
      preflight: async () => {},
      generateEcash: async () => ({ notes: notes2 }),
      receiveEcash: async (n) => { received.push(n); },
      stashFunding: stashPendingFunding,
      markPublishAttempted: markPendingFundingPublishAttempted,
      clearFunding: () => { throw new Error("must not clear unconfirmed stash"); },
      hashNotes: async (n) => sha(n),
      lockAndPublish: async () => { throw new Error("relay ACK timeout"); },
      loadEscrowState: async () => null,
    });
    assert.equal(t2.kind, "lock-failed");
    assert.equal(received.length, 0, "must not re-absorb inline when relay state is unknown");
    assert.equal(listPendingFundings().length, 1);
    assert.equal(listPendingFundings()[0].stage, "publish-attempted");

    // 5f. The "publish started" mark can't be saved -> NO LOCK is published,
    // the notes go straight back to Fedi, and nothing is left saved.
    clearAllPendingFundings();
    received.length = 0;
    const notes3 = "fedi-mark-fails";
    let publishCalls = 0;
    const t3 = await runFediFundAndLock({
      escrowId: "fedi_mark_fails",
      amountMsats: 50_000,
      description: "test",
      onPhase: () => {},
      preflight: async () => {},
      generateEcash: async () => ({ notes: notes3 }),
      receiveEcash: async (n) => { received.push(n); },
      stashFunding: stashPendingFunding,
      markPublishAttempted: () => { throw new Error("QuotaExceededError"); },
      clearFunding: (id) => clearPendingFunding(id),
      hashNotes: async (n) => sha(n),
      lockAndPublish: async () => { publishCalls++; return { lockedNotesHash: sha(notes3) }; },
      loadEscrowState: async () => null,
    });
    assert.equal(t3.kind, "lock-failed");
    assert.equal(publishCalls, 0, "no LOCK may be published when the publish-started mark failed");
    assert.deepEqual(received, [notes3], "the unpublished notes return to Fedi at once");
    assert.equal(listPendingFundings().length, 0, "returned notes leave no saved copy behind");

    // 5g. Same failure, and Fedi refuses the notes back -> still no LOCK; the
    // saved copy stays "spent" (true: never published) so the boot drain
    // returns it without a relay check.
    received.length = 0;
    const notes4 = "fedi-mark-fails-fedi-down";
    let publishCalls2 = 0;
    const t4 = await runFediFundAndLock({
      escrowId: "fedi_mark_fails_2",
      amountMsats: 50_000,
      description: "test",
      onPhase: () => {},
      preflight: async () => {},
      generateEcash: async () => ({ notes: notes4 }),
      receiveEcash: async () => { throw new Error("Fedi busy"); },
      stashFunding: stashPendingFunding,
      markPublishAttempted: () => { throw new Error("QuotaExceededError"); },
      clearFunding: () => { throw new Error("must not clear notes Fedi refused"); },
      hashNotes: async (n) => sha(n),
      lockAndPublish: async () => { publishCalls2++; return { lockedNotesHash: sha(notes4) }; },
      loadEscrowState: async () => null,
    });
    assert.equal(t4.kind, "lock-failed");
    assert.equal(publishCalls2, 0, "no LOCK may be published when the publish-started mark failed");
    const kept = listPendingFundings();
    assert.equal(kept.length, 1);
    assert.equal(kept[0].oobNotes, notes4);
    assert.equal(kept[0].stage, "spent", "never-published notes stay marked spent for the boot drain");
    // ...and the boot drain does return them, with no relay check needed.
    received.length = 0;
    const drained = await drainPendingFundings({ loadEscrow: async () => { throw new Error("relay must not be needed"); } });
    assert.equal(drained.reabsorbed, 1);
    assert.deepEqual(received, [notes4]);
    assert.equal(listPendingFundings().length, 0);

    // 5h. Another tab's drain returns the saved notes to Fedi while this flow
    // awaits hashNotes. The mark then finds no entry: it must throw, and this
    // flow must NOT publish a LOCK holding notes that are already back in Fedi.
    received.length = 0;
    const notes5 = "fedi-drained-by-other-tab";
    let publishCalls3 = 0;
    const t5 = await runFediFundAndLock({
      escrowId: "fedi_other_tab",
      amountMsats: 50_000,
      description: "test",
      onPhase: () => {},
      preflight: async () => {},
      generateEcash: async () => ({ notes: notes5 }),
      receiveEcash: async (n) => { received.push(n); },
      stashFunding: stashPendingFunding,
      markPublishAttempted: markPendingFundingPublishAttempted,
      clearFunding: (id) => clearPendingFunding(id),
      hashNotes: async (n) => {
        // The other tab's drain: stage is "spent", so it returns and clears.
        await drainPendingFundings({});
        return sha(n);
      },
      lockAndPublish: async () => { publishCalls3++; return { lockedNotesHash: sha(notes5) }; },
      loadEscrowState: async () => null,
    });
    assert.equal(t5.kind, "lock-failed");
    assert.equal(publishCalls3, 0, "no LOCK may be published for notes another tab already returned");
    assert.equal(listPendingFundings().length, 0);

    // 5i. The mark refuses an entry that holds different notes.
    stashPendingFunding({ escrowId: "fedi_mismatch", oobNotes: "saved-notes", amountMsats: 50_000 });
    assert.throws(() => markPendingFundingPublishAttempted("fedi_mismatch", sha("other-notes")));
    assert.equal(listPendingFundings()[0].stage, "spent");
    assert.throws(() => markPendingFundingPublishAttempted("fedi_missing", sha("x")));
    clearAllPendingFundings();

    // 5j. "Try again" after an attempt whose notes stayed saved must refuse
    // BEFORE Fedi spends again: a second spend would overwrite the only copy
    // of the first notes. A different trade is unaffected.
    received.length = 0;
    let generated = 0;
    let publishCalls4 = 0;
    const attempt = (escrowId: string, lockWorks: boolean) => runFediFundAndLock({
      escrowId,
      amountMsats: 50_000,
      description: "test",
      onPhase: () => {},
      preflight: async () => {},
      assertNoSavedFunding: assertNoPendingFunding,
      generateEcash: async () => ({ notes: `fedi-retry-${++generated}` }),
      receiveEcash: async (n) => { received.push(n); },
      stashFunding: stashPendingFunding,
      markPublishAttempted: markPendingFundingPublishAttempted,
      clearFunding: (id) => clearPendingFunding(id),
      hashNotes: async (n) => sha(n),
      lockAndPublish: async (_id, n) => {
        publishCalls4++;
        if (!lockWorks) throw new Error("relay ACK timeout");
        return { lockedNotesHash: sha(n) };
      },
      loadEscrowState: async () => ({ status: EscrowStatus.CREATED, lock: { notesHash: null } } as unknown as EscrowState),
    });
    assert.equal((await attempt("fedi_retry", false)).kind, "lock-failed");
    assert.deepEqual(listPendingFundings().map(e => e.oobNotes), ["fedi-retry-1"]);
    const retry = await attempt("fedi_retry", true);
    assert.equal(retry.kind, "lock-failed");
    assert.match(retry.kind === "lock-failed" ? retry.error : "", /No new sats moved/);
    assert.equal(generated, 1, "a retry must not spend from Fedi while the first notes are saved");
    assert.equal(publishCalls4, 1, "a refused retry publishes no second LOCK");
    assert.deepEqual(listPendingFundings().map(e => [e.oobNotes, e.stage]), [["fedi-retry-1", "publish-attempted"]],
      "the first attempt's notes survive the retry");
    assert.equal(received.length, 0);
    assert.equal((await attempt("fedi_other_trade", true)).kind, "locked");
    assert.deepEqual(listPendingFundings().map(e => e.oobNotes), ["fedi-retry-1"]);

    // An unreadable stash is not "nothing saved".
    store.set(scopedStorageKey(PENDING_FUNDINGS_KEY), "{corrupt");
    assert.throws(() => assertNoPendingFunding("fedi_retry"));
    clearAllPendingFundings();
  } finally {
    if (originalWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = originalWindow;
    clearAllPendingFundings();
  }
}

// 6. balance-recovery keeps guard on uncoded transport throws and only clears on coded definite failures.
{
  let status: "intent" | "submitted" | "settled" | null = null;
  let cleared = 0;
  let intents = 0;
  let submitted = 0;
  const terminal = await runRecoveryPayout({
    bolt11: "lnbc100n1p504",
    saveAfter: false,
    payInvoice: async () => { throw new Error("504 Gateway Time-out"); },
    traceContext: { escrowId: "rec_504", amountMsats: 50_000 },
    addOrTouchLightningHandle: () => {},
    onPhase: () => {},
    getPayoutRecord: () => (status ? { status } : null),
    recordPayoutIntent: () => { intents++; status = "intent"; },
    recordPayoutSubmitted: () => { submitted++; status = "submitted"; },
    markPayoutSettled: () => { status = "settled"; },
    clearPayoutRecord: () => { cleared++; status = null; },
  });
  assert.equal(intents, 1);
  assert.equal(submitted, 1);
  assert.equal(cleared, 0, "uncoded transport throw must NOT clear payout guard");
  assert.equal(terminal.kind, "payout-confirming", "uncoded transport throw must surface payout-confirming");

  // Explicit coded failures (LN_PAY_REFUNDED / LN_PAY_SUBMIT_FAILED) DO clear and allow retry.
  for (const code of [LN_PAY_REFUNDED, LN_PAY_SUBMIT_FAILED]) {
    status = null;
    cleared = 0;
    const retryable = await runRecoveryPayout({
      bolt11: "lnbc100n1prefunded",
      saveAfter: false,
      payInvoice: async () => { throw Object.assign(new Error("no route"), { code }); },
      traceContext: { escrowId: `rec_${code}`, amountMsats: 50_000 },
      addOrTouchLightningHandle: () => {},
      onPhase: () => {},
      getPayoutRecord: () => (status ? { status } : null),
      recordPayoutIntent: () => { status = "intent"; },
      recordPayoutSubmitted: () => { status = "submitted"; },
      markPayoutSettled: () => { status = "settled"; },
      clearPayoutRecord: () => { cleared++; status = null; },
    });
    assert.equal(cleared, 1, `${code} clears payout guard`);
    assert.equal(retryable.kind, "payout-failed");
  }
}

// 6b. #43: a withheld-shares LOCK from the Fedi flow is not escrow until its
// RELEASE. The saved notes must outlive the "locked" result, or a WITHDRAW
// leaves the funder with nothing to bring back.
{
  const received: string[] = [];
  const prevWindow = (globalThis as any).window;
  (globalThis as any).window = {
    fediInternal: { async receiveEcash(ecash: string) { received.push(ecash); return { msats: 50_000 }; } },
  };
  try {
    const fund = (escrowId: string, opts: { withheld: boolean; throws?: boolean }) => {
      const notes = `notes-${escrowId}`;
      const lock = { notesHash: sha(notes), ...(opts.withheld ? { withheld: { lockerShareIndex: 1 } } : {}) };
      return runFediFundAndLock({
        escrowId, amountMsats: 50_000, description: "test", onPhase: () => {},
        preflight: async () => {},
        assertNoSavedFunding: assertNoPendingFunding,
        generateEcash: async () => ({ notes }),
        receiveEcash: async (n) => { received.push(n); },
        stashFunding: stashPendingFunding,
        markPublishAttempted: markPendingFundingPublishAttempted,
        clearFunding: clearPendingFunding,
        hashNotes: async (n) => sha(n),
        lockAndPublish: async () => {
          if (opts.throws) throw new Error("relay ACK timeout");
          return { lockedNotesHash: lock.notesHash, withheldUnreleased: opts.withheld };
        },
        loadEscrowState: async () => ({ status: EscrowStatus.LOCKED, lock } as unknown as EscrowState),
      });
    };
    for (const throws of [false, true]) {
      const id = `fedi_withheld_${throws}`;
      const notes = `notes-${id}`;
      assert.equal((await fund(id, { withheld: true, throws })).kind, "locked");
      assert.deepEqual(listPendingFundings().map(e => [e.oobNotes, e.stage]), [[notes, "publish-attempted"]],
        "an unreleased withheld LOCK keeps the saved notes");
      assert.equal(received.length, 0, "and never hands them back while the LOCK stands");

      // The funder takes the sats back: the next drain returns them once.
      const held = memoryWithheldShareStore();
      const withdrawn = await drainPendingFundings({
        loadEscrow: async () => ({
          status: EscrowStatus.CREATED, lock: { notesHash: null },
          rejectedLocks: [{ code: "WITHDRAWN_BEFORE_ACCEPT", event: { payload: { notesHash: sha(notes), withheldShares: true } } }],
        } as unknown as EscrowState),
        withheldShareStore: held,
      });
      assert.equal(withdrawn.reabsorbed, 1);
      assert.deepEqual(received.splice(0), [notes]);
      assert.equal(held.load(id, sha(notes))?.step, "withdraw");
      assert.equal(listPendingFundings().length, 0);
    }

    // Released: the kept entry is cleared, never returned.
    assert.equal((await fund("fedi_released", { withheld: true })).kind, "locked");
    const released = await drainPendingFundings({
      loadEscrow: async () => ({
        status: EscrowStatus.LOCKED,
        lock: { notesHash: sha("notes-fedi_released"), withheld: { lockerShareIndex: 1, releaseEventId: "r" } },
      } as unknown as EscrowState),
      withheldShareStore: memoryWithheldShareStore(),
    });
    assert.equal(released.clearedCommitted, 1);
    assert.equal(received.length, 0);
    assert.equal(listPendingFundings().length, 0);

    // An all-shares LOCK is escrow at once, on both paths.
    for (const throws of [false, true]) {
      assert.equal((await fund(`fedi_all_shares_${throws}`, { withheld: false, throws })).kind, "locked");
      assert.equal(listPendingFundings().length, 0);
    }
  } finally {
    clearAllPendingFundings();
    if (prevWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWindow;
  }
}

// 7. #43 held-back pieces rule for Fedi pending fundings.
{
  const received: string[] = [];
  const prevFedi = (globalThis as any).window;
  (globalThis as any).window = {
    fediInternal: {
      async receiveEcash(ecash: string) { received.push(ecash); return { msats: 50_000 }; },
    },
  };
  try {
    // 7a. Committed unreleased withheld-shares LOCK -> KEPT (not cleared, not re-absorbed).
    const unreleasedNotes = "fedi-withheld-unreleased";
    const withheld = memoryWithheldShareStore();
    stashPendingFunding({ escrowId: "fedi_wh_live", oobNotes: unreleasedNotes, amountMsats: 50_000 });
    markPendingFundingPublishAttempted("fedi_wh_live", sha(unreleasedNotes));
    const sLive = await drainPendingFundings({
      loadEscrow: async () => ({
        status: EscrowStatus.LOCKED,
        lock: { notesHash: sha(unreleasedNotes), withheld: { lockerShareIndex: 0 } },
      } as unknown as EscrowState),
      withheldShareStore: withheld,
    });
    assert.equal(sLive.clearedCommitted, 0, "unreleased withheld LOCK must stay saved");
    assert.equal(sLive.reabsorbed, 0);
    assert.equal(sLive.stillPending, 1);
    assert.equal(listPendingFundings().length, 1);
    clearAllPendingFundings();

    // 7b. EXPIRED unconfirmed with NO held-back share record -> KEPT (fail closed).
    const expLegacyNotes = "fedi-expired-no-withheld";
    stashPendingFunding({ escrowId: "fedi_exp_none", oobNotes: expLegacyNotes, amountMsats: 50_000 });
    markPendingFundingPublishAttempted("fedi_exp_none", sha(expLegacyNotes));
    const sNone = await drainPendingFundings({
      loadEscrow: async () => ({ status: EscrowStatus.EXPIRED, lock: { notesHash: null } } as unknown as EscrowState),
      withheldShareStore: memoryWithheldShareStore(),
    });
    assert.equal(sNone.reabsorbed, 0, "EXPIRED without held-back share record must fail closed");
    assert.equal(sNone.stillPending, 1);
    assert.equal(received.length, 0);
    clearAllPendingFundings();

    // 7c. EXPIRED unconfirmed whose held-back shares were already released -> KEPT.
    const expRelNotes = "fedi-expired-released";
    const relStore = memoryWithheldShareStore();
    assert(relStore.save({
      escrowId: "fedi_exp_rel",
      notesHash: sha(expRelNotes),
      shares: [{ shareIndex: 1, plaintext: "s1" }, { shareIndex: 2, plaintext: "s2" }],
      savedAt: Date.now(),
    }));
    assert(relStore.choose("fedi_exp_rel", sha(expRelNotes), "release"));
    stashPendingFunding({ escrowId: "fedi_exp_rel", oobNotes: expRelNotes, amountMsats: 50_000 });
    markPendingFundingPublishAttempted("fedi_exp_rel", sha(expRelNotes));
    const sRel = await drainPendingFundings({
      loadEscrow: async () => ({ status: EscrowStatus.EXPIRED, lock: { notesHash: null } } as unknown as EscrowState),
      withheldShareStore: relStore,
    });
    assert.equal(sRel.reabsorbed, 0, "EXPIRED with released held-back shares must NEVER re-absorb");
    assert.equal(sRel.stillPending, 1);
    assert.equal(received.length, 0);
    clearAllPendingFundings();

    // 7d. EXPIRED unconfirmed with unreleased held-back shares, retire fails -> KEPT.
    const expFailNotes = "fedi-expired-retire-fails";
    const baseFailStore = memoryWithheldShareStore();
    assert(baseFailStore.save({
      escrowId: "fedi_exp_fail",
      notesHash: sha(expFailNotes),
      shares: [{ shareIndex: 1, plaintext: "s1" }, { shareIndex: 2, plaintext: "s2" }],
      savedAt: Date.now(),
    }));
    const retireFailsStore: WithheldShareStore = {
      save: (r) => baseFailStore.save(r),
      load: (id, h) => baseFailStore.load(id, h),
      choose: (id, h, s) => baseFailStore.choose(id, h, s),
      retire: () => false,
    };
    stashPendingFunding({ escrowId: "fedi_exp_fail", oobNotes: expFailNotes, amountMsats: 50_000 });
    markPendingFundingPublishAttempted("fedi_exp_fail", sha(expFailNotes));
    const sFail = await drainPendingFundings({
      loadEscrow: async () => ({ status: EscrowStatus.EXPIRED, lock: { notesHash: null } } as unknown as EscrowState),
      withheldShareStore: retireFailsStore,
    });
    assert.equal(sFail.reabsorbed, 0, "failed retire must block re-absorb");
    assert.equal(sFail.stillPending, 1);
    assert.equal(received.length, 0);

    // 7e. Same EXPIRED entry once retire succeeds -> tombstoned AND re-absorbed.
    const sOk = await drainPendingFundings({
      loadEscrow: async () => ({ status: EscrowStatus.EXPIRED, lock: { notesHash: null } } as unknown as EscrowState),
      withheldShareStore: baseFailStore,
    });
    assert.equal(sOk.reabsorbed, 1, "EXPIRED with durably retired held-back shares re-absorbs");
    assert.equal(baseFailStore.load("fedi_exp_fail", sha(expFailNotes))?.step, "withdraw");
    assert.deepEqual(received, [expFailNotes]);
    assert.equal(listPendingFundings().length, 0);

    // 7f. Rejected withheld-shares LOCK: retire failure blocks re-absorb; success tombstones & re-absorbs.
    received.length = 0;
    const rejNotes = "fedi-rejected-withheld";
    const rejStore = memoryWithheldShareStore();
    const rejFailStore: WithheldShareStore = {
      save: (r) => rejStore.save(r),
      load: (id, h) => rejStore.load(id, h),
      choose: (id, h, s) => rejStore.choose(id, h, s),
      retire: () => false,
    };
    stashPendingFunding({ escrowId: "fedi_rej_wh", oobNotes: rejNotes, amountMsats: 50_000 });
    markPendingFundingPublishAttempted("fedi_rej_wh", sha(rejNotes));
    const rejectedState = {
      status: EscrowStatus.EXPIRED,
      lock: { notesHash: null },
      rejectedLocks: [{
        code: "EXPIRED_BEFORE_LOCK",
        event: { payload: { notesHash: sha(rejNotes), withheldShares: true } },
      }],
    } as unknown as EscrowState;
    const sRejFail = await drainPendingFundings({
      loadEscrow: async () => rejectedState,
      withheldShareStore: rejFailStore,
    });
    assert.equal(sRejFail.reabsorbed, 0, "rejected withheld LOCK must not re-absorb if retire fails");
    assert.equal(received.length, 0);
    const sRejOk = await drainPendingFundings({
      loadEscrow: async () => rejectedState,
      withheldShareStore: rejStore,
    });
    assert.equal(sRejOk.reabsorbed, 1);
    assert.equal(rejStore.load("fedi_rej_wh", sha(rejNotes))?.step, "withdraw");
    assert.deepEqual(received, [rejNotes]);
    assert.equal(listPendingFundings().length, 0);
  } finally {
    (globalThis as any).window = prevFedi;
    clearAllPendingFundings();
  }
}

setLocalStorageUserScope(null);
console.log("PASS storage, payout-journal, Fedi recovery, and balance-recovery hardening checks");
