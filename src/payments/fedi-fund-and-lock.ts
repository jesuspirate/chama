// ══════════════════════════════════════════════════════════════════════════
// Chama — Atomic Fedi fund-and-lock orchestrator (fund-loss guard)
// ══════════════════════════════════════════════════════════════════════════
//
// The Fedi Mini-App funding path is NOT the BOLT11 path in fund-and-lock.ts.
// In a Fedi webview the host wallet mints ecash directly via
// `window.fediInternal.generateEcash`, so there is no invoice to poll — we
// spend ecash out of Fedi and lock those out-of-band bearer notes into 2-of-3
// SSS escrow. The catch: the spend and the lock are two steps, and between
// them the sats live ONLY in a JS variable. Native (createEscrowLock) is
// immune because it spends + SSS-splits atomically inside the SDK; the Fedi
// path is not, so it dropped sats on abort / lock-throw / crash.
//
// This orchestrator makes the Fedi path atomic the way the v0.1.68 CLAIM path
// is: it STASHES the spent notes to crash-durable storage before the lock,
// and RE-ABSORBS them back into Fedi on any exit that isn't a confirmed LOCK.
// Ecash is committed only once the LOCK publishes with our notesHash; every
// other outcome — abort, amount mismatch, publish failure, racing tab, reload,
// crash — refunds, so the user is always whole.
//
// Pure and dependency-injected (no React, no Fedimint imports) so the whole
// flow is testable in isolation — mirrors runFundAndLock. The hook binds the
// dependencies to the live wallet; the AtomicFundingModal renders the phases.

import type { FundAndLockPhase, FundAndLockTerminal } from "./fund-and-lock.js";
import type { SelectedMenuItem } from "../escrow-engine/types.js";

// ── Dependencies (bound to the live wallet in useEscrow) ───────────────────

export interface RunFediFundAndLockDeps {
  /** Pre-spend state gate — bridge.preflightLock. Throws if the trade is not
   *  in a lockable state. Runs BEFORE any ecash leaves Fedi. */
  preflight: (escrowId: string) => Promise<void>;
  /** Spend ecash out of Fedi → OOB bearer notes — generateFediEcash. Throws on
   *  insufficient funds BEFORE any spend (Fedi mints nothing it can't back). */
  generateEcash: (
    amountMsats: number,
    memo?: string,
  ) => Promise<{ notes: string }>;
  /** Re-absorb OOB notes back into Fedi — receiveFediEcash, bound WITHOUT an
   *  expectedMsats so repeated boot-drain attempts stay idempotent. */
  receiveEcash: (notes: string) => Promise<unknown>;
  /** Persist spent notes to crash-durable storage — stashPendingFunding.
   *  Synchronous (localStorage); no await that could itself be interrupted. */
  stashFunding: (input: {
    escrowId: string;
    oobNotes: string;
    amountMsats: number;
  }) => void;
  /** Pre-spend probe — assertPendingFundingWritable. Throws when the stash
   *  can't be read or written, so funding refuses before any ecash leaves
   *  Fedi. Optional so older callers/tests run unchanged. */
  assertStashWritable?: () => void;
  /** Pre-spend guard — assertNoPendingFunding. Throws when an earlier attempt
   *  at this trade still has saved notes: the stash holds one entry per trade,
   *  so spending again would overwrite their only copy. */
  assertNoSavedFunding?: (escrowId: string) => void;
  /** Remove the stash entry — clearPendingFunding. Called only on a confirmed
   *  outcome (LOCK committed with our notes, or re-absorb confirmed). */
  clearFunding: (escrowId: string) => void;
  /** Hash OOB notes exactly as the LOCK does (SHA-256 hex) — hashNotes. Used to
   *  confirm the published LOCK committed OUR notes, not a racing tab's. */
  hashNotes: (notes: string) => Promise<string>;
  /** Lock OOB notes into 2-of-3 SSS escrow + publish LOCK. Returns the notesHash
   *  the resulting state committed to (null if no LOCK applied — e.g. a stale-
   *  suppression resolve on a terminal trade). Throws on amount mismatch or
   *  publish failure. `withheldUnreleased` is true while that LOCK still holds
   *  back shares (#43): it is not escrow until its RELEASE. */
  lockAndPublish: (
    escrowId: string,
    notes: string,
    opts: { savedHandleId?: string; paymentDetailsInChat?: boolean; selectedItems?: SelectedMenuItem[] },
  ) => Promise<{ lockedNotesHash: string | null; withheldUnreleased?: boolean }>;
  /** Mark the stashed funding as having entered LOCK publishing so boot drain
   *  never re-absorbs without checking relay state. */
  markPublishAttempted?: (escrowId: string, notesHash: string) => void;
  /** Fresh relay load + replay used to rule out a committed LOCK before
   *  re-absorbing after an ambiguous lockAndPublish error. */
  loadEscrowState?: (escrowId: string) => Promise<import("../escrow-engine/types.js").EscrowState | null>;
}

export interface RunFediFundAndLockOpts extends RunFediFundAndLockDeps {
  /** Trade ID being funded. */
  escrowId: string;
  /** Trade amount in msats. */
  amountMsats: number;
  /** Memo embedded in the generated ecash. */
  description: string;
  /** Optional handle to reveal in the LOCK payload. */
  savedHandleId?: string;
  paymentDetailsInChat?: boolean;
  /** Optional menu basket snapshot to attach to LOCK. */
  selectedItems?: SelectedMenuItem[];
  /** Phase callback — granular UI updates. */
  onPhase: (phase: FundAndLockPhase) => void;
  /** Caller-controlled abort (modal Cancel, unmount). */
  signal?: AbortSignal;
}

// ── Helpers ────────────────────────────────────────────────────────────────

function errMessage(e: unknown, fallback: string): string {
  const msg = (e instanceof Error ? e.message : String(e ?? "")).trim();
  return msg || fallback;
}

function isProvenPrePublishRefusal(e: unknown): boolean {
  const code = typeof (e as { code?: unknown })?.code === "string" ? (e as { code: string }).code : "";
  if (code === "FED_MISMATCH_NOTES" || code === "FED_UNVERIFIED_NOTES") return true;
  const msg = errMessage(e, "");
  return msg.includes("No LOCK was published") || msg.includes("No sats moved");
}

/** Item 1 (realized as copy, not a gate — there is no Fedi host-wallet balance
 *  API to pre-read): map an insufficient-funds-shaped generate failure to a
 *  clear message. generateEcash throws BEFORE any spend, so this is a clean
 *  no-loss exit. */
function fediGenerateErrorCopy(e: unknown): string {
  const msg = errMessage(e, "");
  if (/insufficient|not enough|exceeds|too large/i.test(msg)) {
    return "Not enough in your Fedi wallet for this trade. Top up your Fedi balance and try again.";
  }
  return `Fedi ecash funding failed: ${msg || "Fedi wallet did not return ecash."}`;
}

/** Shared recovery for every post-spend lock failure: re-absorb, then report
 *  lock-failed with copy that tells the truth about where the sats are. */
async function recoverFailedLock(
  reabsorb: () => Promise<boolean>,
  originalError: string,
  emit: (p: FundAndLockPhase) => void,
  stashed = true,
): Promise<FundAndLockTerminal> {
  const recovered = await reabsorb();
  originalError = originalError.replace(/Local apply failed:[\s\S]*/, "This trade could no longer be locked.");
  const err = recovered
    ? `${originalError} Your sats were returned to your Fedi wallet.`
    : stashed
      ? `${originalError} Your sats are saved — Chama will return them to your Fedi wallet next time you open it.`
      : `${originalError} ${UNSAVED_NOTES_COPY}`;
  emit({ kind: "lock-failed", error: err });
  return { kind: "lock-failed", error: err };
}

/** Our LOCK landed. Drop the saved notes only once they are really in escrow: a
 *  withheld-shares LOCK (#43) can still be withdrawn or refused, and the saved
 *  copy is the only thing that brings those sats back. The boot drain settles a
 *  kept entry (cleared after RELEASE, returned to Fedi after WITHDRAW). Mirrors
 *  shouldClearNativeLockAfterPublish. */
function settleLockedFunding(clear: () => void, withheldUnreleased: boolean | undefined): void {
  if (!withheldUnreleased) clear();
}

/** The one state with no durable copy: the stash write failed after the spend,
 *  Fedi refused the notes back and no LOCK holds them. Nothing will retry, so
 *  say so plainly rather than promise a return that cannot happen. */
const UNSAVED_NOTES_COPY =
  "Chama could not return your sats to your Fedi wallet or save a copy on this device, so they may be lost. Please report this trade.";

// ── runFediFundAndLock ─────────────────────────────────────────────────────

/** Compose preflight → generate → stash → lock → confirm/refund into one
 *  atomic flow. Resolves with the terminal phase; never rejects (callers
 *  branch on the returned kind, like runFundAndLock). */
export async function runFediFundAndLock(
  opts: RunFediFundAndLockOpts,
): Promise<FundAndLockTerminal> {
  const emit = (p: FundAndLockPhase) => opts.onPhase(p);
  const { escrowId, amountMsats, description, signal } = opts;

  emit({ kind: "requesting-fedi-ecash" });

  // Pre-spend state gate. A throw here is BEFORE any ecash leaves Fedi — clean
  // exit, nothing to recover.
  try {
    await opts.preflight(escrowId);
  } catch (e) {
    const err = errMessage(e, "This trade can no longer be funded.");
    emit({ kind: "lock-failed", error: err });
    return { kind: "lock-failed", error: err };
  }

  if (signal?.aborted) {
    emit({ kind: "aborted" });
    return { kind: "aborted" };
  }

  // The stash is the only durable copy of the notes once they leave Fedi.
  // Prove it can be written now, while refusing still costs nothing.
  try {
    opts.assertStashWritable?.();
  } catch {
    const err =
      "Can't fund safely right now — this device can't save a safety copy of the payment. No sats moved.";
    emit({ kind: "lock-failed", error: err });
    return { kind: "lock-failed", error: err };
  }

  // An earlier attempt at this trade may have ended with its notes saved while
  // its LOCK is unconfirmed. Never spend again over that copy.
  try {
    opts.assertNoSavedFunding?.(escrowId);
  } catch {
    const err =
      "An earlier payment for this trade is still saved on this device, so Chama did not take a second one. Reopen Chama in Fedi to check on it. No new sats moved.";
    emit({ kind: "lock-failed", error: err });
    return { kind: "lock-failed", error: err };
  }

  // Spend ecash OUT of Fedi. A throw is still pre-spend (Fedi mints nothing it
  // can't back), so also a clean exit.
  let notes: string;
  try {
    ({ notes } = await opts.generateEcash(amountMsats, description));
  } catch (e) {
    const err = fediGenerateErrorCopy(e);
    emit({ kind: "lock-failed", error: err });
    return { kind: "lock-failed", error: err };
  }

  // The sats have now LEFT Fedi and live only in `notes`. Persist them
  // synchronously BEFORE the abort-check + lock can drop them.
  let stashed = true;
  try {
    opts.stashFunding({ escrowId, oobNotes: notes, amountMsats });
  } catch (e) {
    console.error("[chama] fedi-fund: stash write failed after the spend:", e);
    stashed = false;
  }

  // The notesHash the LOCK must commit to for the spend to count as committed.
  const expectedNotesHash = await opts.hashNotes(notes);

  // Re-absorb the spent notes back into Fedi. true ⇒ Fedi confirmed receipt and
  // the stash was cleared; false ⇒ stash kept for the boot drain.
  const reabsorb = async (): Promise<boolean> => {
    try {
      await opts.receiveEcash(notes);
      opts.clearFunding(escrowId);
      return true;
    } catch {
      return false;
    }
  };

  // No durable copy: hand the notes straight back to Fedi instead of locking
  // with nothing to recover from if the app dies mid-lock. Only when Fedi
  // refuses them too does the lock go ahead, because the LOCK's own refund
  // path is then the only recovery left; dropping the notes is never one.
  if (!stashed) {
    if (await reabsorb()) {
      const err =
        "This device couldn't save a safety copy of the payment, so Chama returned your sats to your Fedi wallet. Nothing was locked.";
      emit({ kind: "lock-failed", error: err });
      return { kind: "lock-failed", error: err };
    }
  }

  // Caller aborted after the spend → refund and report aborted (EXIT A).
  if (signal?.aborted) {
    const recovered = await reabsorb();
    if (!recovered && !stashed) {
      emit({ kind: "lock-failed", error: UNSAVED_NOTES_COPY });
      return { kind: "lock-failed", error: UNSAVED_NOTES_COPY };
    }
    emit({ kind: "aborted" });
    return { kind: "aborted" };
  }

  emit({ kind: "fedi-ecash-created" });
  emit({ kind: "locking" });

  // Mark publish-attempted BEFORE calling lockAndPublish so a crash or
  // ambiguous network error never blindly re-absorbs notes that landed on relays.
  // Fail closed: if the mark can't be saved, the stash still says "spent", and
  // the boot drain would hand these notes back to Fedi without checking relays.
  // The mark also throws when the saved copy is gone or holds other notes (a
  // second tab's drain may already have returned them to Fedi).
  // Publishing then could hollow out a LOCK that did land. Nothing is published
  // yet, so the notes go back to Fedi now (or stay saved as "spent", which is
  // true) and no LOCK is attempted.
  if (stashed) {
    try {
      opts.markPublishAttempted?.(escrowId, expectedNotesHash);
    } catch (e) {
      console.error("[chama] fedi-fund: markPublishAttempted failed; not publishing:", e);
      const recovered = await reabsorb();
      const err = recovered
        ? "Chama could not confirm this device's safety copy before locking, so it returned your sats to your Fedi wallet. Nothing was locked."
        : "Chama could not confirm this device's safety copy before locking, so it did not lock. If your sats are not back in your Fedi wallet yet, Chama returns them the next time you open it in Fedi.";
      emit({ kind: "lock-failed", error: err });
      return { kind: "lock-failed", error: err };
    }
  }

  // Lock the notes + publish LOCK.
  let lockedNotesHash: string | null;
  let withheldUnreleased: boolean | undefined;
  try {
    ({ lockedNotesHash, withheldUnreleased } = await opts.lockAndPublish(escrowId, notes, {
      savedHandleId: opts.savedHandleId, paymentDetailsInChat: opts.paymentDetailsInChat,
      selectedItems: opts.selectedItems,
    }));
  } catch (e) {
    const msg = errMessage(e, "LOCK failed.");
    if (opts.loadEscrowState && !isProvenPrePublishRefusal(e)) {
      const replayed = await opts.loadEscrowState(escrowId).catch(() => null);
      if (replayed?.lock?.notesHash === expectedNotesHash) {
        settleLockedFunding(
          () => opts.clearFunding(escrowId),
          !!replayed.lock.withheld && !replayed.lock.withheld.releaseEventId,
        );
        emit({ kind: "locked" });
        return { kind: "locked" };
      }
      const uncommitted = replayed != null && (
        (!!replayed.lock?.notesHash && replayed.lock.notesHash !== expectedNotesHash)
        || !!replayed.rejectedLocks?.some((row) => row.event.payload.notesHash === expectedNotesHash)
        || (replayed.status === "CANCELLED" && !replayed.lock?.notesHash)
      );
      if (!uncommitted) {
        const err = stashed
          ? `${msg} Your sats are saved while Chama confirms whether the lock reached relays.`
          : `${msg} ${UNSAVED_NOTES_COPY}`;
        emit({ kind: "lock-failed", error: err });
        return { kind: "lock-failed", error: err };
      }
    }
    return await recoverFailedLock(reabsorb, msg, emit, stashed);
  }

  // Positive confirmation: commit ONLY on a genuine LOCKED-with-our-notesHash.
  // Anything else — a stale-suppression resolve on a terminal/cancelled trade,
  // or a LOCK that committed DIFFERENT notes (a racing tab locked first) —
  // means our notes are still live, so refund them. Unknown ⇒ don't assume
  // committed. This closes the silent hole where the lock action swallows
  // "Cannot LOCK"/"TERMINAL" and resolves without throwing.
  if (lockedNotesHash !== null && lockedNotesHash === expectedNotesHash) {
    settleLockedFunding(() => opts.clearFunding(escrowId), withheldUnreleased);
    emit({ kind: "locked" });
    return { kind: "locked" };
  }

  return await recoverFailedLock(
    reabsorb,
    "This trade was no longer lockable.",
    emit,
    stashed,
  );
}
