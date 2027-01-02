import { suppressedVoteError } from '../escrow-engine/vote-suppression.js';
import { refreshBalanceInto, withBalanceReadState } from "./balance-read-state.js";
import { decideReconcileBalance } from "../fedimint/reconcile-balance.js";
import { recoverOwnedBonds, findOwnedBond, type BondRecoveryReport } from '../bond-multisig/bond-recovery.js';
import { getExistingSeed, confirmSeedBackupOnRelays, SeedBackupUnconfirmed } from '../fedimint/seed-manager.js';
import { assertBondClaimReady } from '../bond-multisig/manage-actions.js';
import { readLivenessBonds } from "../arbiters/liveness-evidence.js";
import { isSignerApprovalError, signerAction } from "../escrow-engine/signer-approval.js";
import type { FederationInspection } from "../fedimint/federation-inspection.js";
import { waitForFundingWallet } from "../payments/funding-wallet-ready.js";
import { rejectedLockRecovery } from "../fedimint/rejected-lock-recovery.js";
import { assertOnchainFundingWindow, fundingInvoiceSeconds, assertFundingInvoiceWithinSeat } from "../payments/seat-funding.js";
import { abandonPreparedInvoice, adoptPreparedInvoice, preparationTicket, prepareInvoice, releasePreparedInvoice, type PreparedInvoiceTerms } from "../payments/prepared-funding-invoice.js";
import { perfLockStep } from "../ui/perf-probe.js";

/** The lifetime asked of the gateway for a funding invoice: the flow's
 *  request capped by the seat, minus a 45 s margin. One rule for a fresh
 *  invoice and for one prepared during the Lock hold. */
/** fund-and-lock's DEFAULT_PAYMENT_DEADLINE_MS in seconds (that module is
 *  loaded lazily; a test pins the two equal). */
const PAYMENT_DEADLINE_SECONDS = 900;
function fundingRequestSeconds(requested: number | undefined, seatDeadline: number | undefined): number {
  return Math.max(1, Math.min(requested ?? 900, fundingInvoiceSeconds(seatDeadline)) - 45);
}
function preparedTerms(
  escrowId: string, federationId: string, amountMsats: number, description: string,
  opts: { savedHandleId?: string; paymentDetailsInChat?: boolean; selectedItems?: SelectedMenuItem[] },
  seatDeadline: number | undefined,
): PreparedInvoiceTerms {
  return {
    escrowId, federationId, amountMsats, description,
    savedHandleId: opts.savedHandleId, paymentDetailsInChat: opts.paymentDetailsInChat,
    itemsKey: opts.selectedItems?.length ? JSON.stringify(opts.selectedItems) : "", seatDeadline,
  };
}
import { recordPaidLockRecovery, assertPaidLockRecoveryWritable } from "../payments/paid-lock-recovery.js";
import { isLateOnchainDeposit, preLockDeadline, JOIN_HOLD_LOCK_GRACE_SECONDS, getEffectiveParticipantAt } from "../escrow-engine/types.js";
import { conductStanding, type BondConductProof } from "../escrow-engine/conduct-standing.js";
import { SIGNET as PUBLIC_SIGNET } from "../bond-multisig/multisig.js";
import { readConductSpend, publicConductRecord, type PublicConductRecord } from "../escrow-engine/public-conduct.js";
import { readPublicConductTrades } from "../escrow-engine/public-conduct-read.js";
import { stalledPayoutEligibility } from "../escrow-engine/onchain-stalled.js";
import type { SettlementPayload } from "../escrow-engine/types.js";
import { SETTLEMENT_EXPLORER_TIMEOUT_MS } from '../bond-multisig/fund-watcher.js';
import { observeOnchainAttention, type OnchainObservation } from '../escrow-engine/onchain-attention.js';
import { maybeNotifyOnchainAttention } from '../notifications/notify-service.js';
import { settlementWinner, winnerSettlementChoice, assertWinnerMayChoose } from "../escrow-engine/onchain-settlement-choice.js";
import { findEscrowFundingUtxos, deriveCommittedBondKey, escrowDepositWindowSafe } from "../bond-multisig/onchain-escrow-funding.js";
import { escrowFundingMinConfs, findCorroboratedEscrowFunding, disputeSpendSet } from "../bond-multisig/escrow-chain-reads.js";
import { createSharedChainRead } from "../bond-multisig/shared-chain-read.js";
import { finalRefundSettlementProof, observedRefundSpend } from "../escrow-engine/onchain-settlement-transport.js";
import { fundingArbiter, fundingTermsError, onchainFundingInputsChanged, onchainLockError, onchainFunder } from "../escrow-engine/onchain-funding-terms.js";
import { assertCreatePaymentMethods, assertJoinPaymentMethods, assertTradePaymentDetails, needsTradePaymentDetails } from "../payments/trade-payment-details.js";
import { getSavedHandle } from "../payments/saved-handles.js";
import { getOnchainPaymentChoice, onchainLockHandleParams, saveOnchainPaymentChoice, writeOnchainPaymentChoice } from "../payments/onchain-payment-choice.js";
import { fetchCashChoiceCopy, publishCashChoiceCopy } from "../payments/onchain-payment-choice-relay.js";
import { onchainLockAlreadySent, pendingOnchainLockRecoveries } from "../escrow-engine/onchain-lock-recovery.js";
import { fundingPremiumMsats } from "../payments/funding-premium.js";
import { nativeLockEarmarks } from "../fedimint/pending-native-locks.js";
import { lockFromBalance } from "../payments/lock-from-balance.js";
import { spendableBalanceMsats, payoutEarmarks } from "../ui/decisions.js";
import { errorText } from "../payments/error-text.js";
import { createFundingInvoiceJournal, fundingStorageFailure } from "../payments/abandoned-invoices.js";
import { parseAvatar, saveAvatar, type Avatar } from "../ui/avatars.js";
import { notificationWindowAllows } from "../notifications/quiet-window.js";
import { latestNotificationActivityAt, debugQuietNotification } from "../notifications/notify-service.js";
import { getCurrentLang, translate } from "../i18n/index.js";
// ══════════════════════════════════════════════════════════════════════════
// useEscrow — React hook connecting UI to the Nostr escrow engine
// ══════════════════════════════════════════════════════════════════════════

// ── localStorage helpers for escrow ID persistence ────────────────────────
const LEGACY_STORAGE_KEY = "chama_escrow_ids";
const MAX_SAVED_ESCROW_IDS = 50;
// Re-fire active discovery this long after the connected-relay set last grew.
// A slow webview brings relays up staggered; the timer resets on each new
// connection, so a burst coalesces into ONE re-discovery once things settle.
const RELAY_GROWTH_DEBOUNCE_MS = 1_500;
// The first connected relay is the signal to START discovery, not a reason to
// wait. RelayManager's fetchOnce still quorum-gates the actual REQ, so an
// immediate first run cannot resolve from a partial single-relay history.
// Later relay arrivals retain the debounce above to coalesce staggered growth.
const INITIAL_DISCOVERY_DELAY_MS = 0;
// Soft-gate readiness wait (relay-connect resilience). A user action that lands
// during the connect→init handshake window waits this long for ≥1 relay (and a
// signer) instead of hard-failing with "Not connected"; if it never goes ready
// the action surfaces a retriable error rather than a dead-end.
const READY_WAIT_MS = 5_000;
const READY_POLL_MS = 250;
// Fund moves sats — a slightly longer in-window wait covers a wallet that is
// finishing (re)join, but on timeout we STILL fail (fresh tap required); we
// never queue a deferred payment. One tap = one intent.
const FUND_READY_WAIT_MS = 6_000;
const FEDIMINT_WALLET_NOT_READY =
  "Chama wallet disconnected. Tap Reconnect and try again.";
const FEDI_ECASH_UNAVAILABLE =
  "Fedi wallet ecash funding is not available in this Fedi build. Chama did not create a Lightning invoice. Update Fedi, or use the Android APK/Tauri for this trade.";

// ── A1: resolve tenure across renewals ──────────────────────────────────────
//
// Stamps each bond's PROVEN tenure start by walking its announced lineage
// on-chain (bond-lineage.ts). Costs nothing for a bond that claims no ancestry,
// which today is every bond — so this is free until renewals start appearing,
// then bounded.
//
// Two budgets, because this runs on the CREATE path where latency is a real
// cost: at most LINEAGE_BONDS_PER_FETCH bonds get walked, each capped at
// LINEAGE_HOPS_PER_BOND hops. Exceeding a budget UNDER-reports tenure, which
// is the safe direction — a bond that looks younger than it is seats smaller
// trades, and its owner can see why on the card.
const LINEAGE_BONDS_PER_FETCH = 8;
const LINEAGE_HOPS_PER_BOND = 8;

async function resolveLineageTenure(
  bonds: VerifiedBond[],
  fetchJson: EsploraFetch,
): Promise<void> {
  let walked = 0;
  for (const bond of bonds) {
    if (!bond.lineage || walked >= LINEAGE_BONDS_PER_FETCH) continue;
    walked++;
    try {
      const proven = await verifyBondLineage({
        lineage: bond.lineage,
        currentFundingTxid: bond.fundingTxid,
        network: BOND_NETWORK,
        fetchJson,
        maxHops: LINEAGE_HOPS_PER_BOND,
      });
      bond.tenureFromHeight = tenureStartHeight(bond, proven);
      bond.lineageProven = { provenHops: proven.provenHops, claimedHops: proven.claimedHops };
    } catch (e) {
      // Fail-soft, and fail SHORT: an unwalkable claim leaves tenure measured
      // from the current UTXO, exactly as it was before A1.
      console.warn("[chama] lineage walk failed; tenure falls back to this bond's own age:", e);
    }
  }
}


/** The sats a LOCK committed at the on-chain escrow. A settlement must spend
 *  at least this much, whatever later deposits do (H7). */
function committedEscrowSats(terms: { amountSats: string }): bigint {
  if (!/^\d+$/.test(terms.amountSats)) throw new Error("The on-chain lock names no valid amount.");
  return BigInt(terms.amountSats);
}

function isFediMiniAppRuntime(): boolean {
  if (typeof window !== "undefined" && Boolean((window as any).fediInternal)) return true;
  if (typeof navigator === "undefined") return false;
  return /\bFedi\b/i.test(navigator.userAgent || "");
}

function escrowStorageKey(pubkey?: string | null): string {
  // Sim mode keeps its own id list: a sandbox trade must never be reloaded
  // (or offered) in the real world, where every event backing it is dropped.
  return worldScopedKey(pubkey ? `${LEGACY_STORAGE_KEY}:${pubkey}` : LEGACY_STORAGE_KEY);
}

function parseSavedEscrowIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch { return []; }
}

function getSavedEscrowIds(pubkey?: string | null): string[] {
  try {
    return parseSavedEscrowIds(localStorage.getItem(escrowStorageKey(pubkey)));
  } catch { return []; }
}

function saveEscrowId(id: string, pubkey?: string | null) {
  try {
    const ids = getSavedEscrowIds(pubkey);
    if (!ids.includes(id)) {
      ids.unshift(id); // newest first
      localStorage.setItem(escrowStorageKey(pubkey), JSON.stringify(ids.slice(0, MAX_SAVED_ESCROW_IDS)));
    }

    // Once a scoped user touches the trade, remove that ID from the old
    // global bucket so multi-npub browsers do not briefly resurrect past
    // active-trade pills for the wrong signer on reload.
    if (pubkey) {
      const legacy = parseSavedEscrowIds(localStorage.getItem(LEGACY_STORAGE_KEY))
        .filter(savedId => savedId !== id);
      if (legacy.length > 0) {
        localStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify(legacy.slice(0, MAX_SAVED_ESCROW_IDS)));
      } else {
        localStorage.removeItem(LEGACY_STORAGE_KEY);
      }
    }
  } catch {}
}

function removeEscrowId(id: string, pubkey?: string | null) {
  try {
    for (const key of new Set([escrowStorageKey(pubkey), LEGACY_STORAGE_KEY])) {
      const ids = parseSavedEscrowIds(localStorage.getItem(key)).filter(i => i !== id);
      if (ids.length > 0) localStorage.setItem(key, JSON.stringify(ids));
      else localStorage.removeItem(key);
    }
  } catch {}
}

const EXPIRED_UNFUNDED_KEY_PREFIX = "chama_expired_unfunded_v1:";
const expiredUnfundedKey = (pubkey: string) => worldScopedKey(EXPIRED_UNFUNDED_KEY_PREFIX + pubkey);

function getExpiredUnfundedIds(pubkey: string): Set<string> {
  try {
    return new Set(parseSavedEscrowIds(localStorage.getItem(expiredUnfundedKey(pubkey))));
  } catch { return new Set(); }
}

function rememberExpiredUnfundedId(id: string, pubkey: string): void {
  try {
    const ids = [...getExpiredUnfundedIds(pubkey)];
    if (!ids.includes(id)) ids.unshift(id);
    localStorage.setItem(expiredUnfundedKey(pubkey), JSON.stringify(ids.slice(0, 200)));
    removeEscrowId(id, pubkey);
  } catch {}
}

// Forgotten-trade denylist lives in its own testable module (storage/
// forgotten-trades.ts).

import { useState, useEffect, useCallback, useRef } from "react";
import { isExpiredUnfundedListing } from "../escrow-engine/expired-listing.js";
import {
  getForgottenEscrowIds,
  addForgottenEscrowId,
  unforgetEscrowId,
} from "../storage/forgotten-trades.js";
import {
  EscrowClient,
  type LoadFailure,
  type EscrowClientConfig,
  type EscrowClientCallbacks,
  type Signer,
  detectSigner,
  NIP07Signer,
} from "../escrow-engine/index.js";
import {
  type EscrowState,
  type ParsedEscrowEvent,
  type ChatPayload,
  type ChatImageAttachment,
  type SelectedMenuItem,
  EscrowStatus,
  EscrowEventKind,
  Role,
  Outcome,
} from "../escrow-engine/types.js";
import { listTradeIndex, recordTradeToIndex, removeTradeFromIndex } from "../escrow-engine/trade-index.js";
import {
  canManuallyRenewListing,
  keepLapsedOfferForPresence,
  buildRenewCreateParams,
  isSellerOwnedListing,
} from "../escrow-engine/listing-renewal.js";
import { retireListing } from "../escrow-engine/listing-renewal-ledger.js";
import { trancheGate, tranchesForPlan, buildNextTrancheParams } from "../escrow-engine/tranche.js";
import { MAX_SLICE_EXPOSURE_MSATS } from "../escrow-engine/slice-policy.js";
import { TRADE_SLICING_ENABLED } from "../escrow-engine/experimental-escrow-features.js";
import { publishDeliveredClaim } from "../payments/delivered-claim.js";
import { defaultCreditObserver, recordClaimCredit } from "../payments/claim-credit-ledger.js";
import {
  canEditListing,
  editsAreMeaningful,
  buildEditCreateParams,
  type ListingEdits,
} from "../escrow-engine/listing-edit.js";
import {
  FedimintClient,
  EscrowFedimintBridge,
  resolveFederationForCommunity,
  setCustomFederationInvite,
  hasCustomFederation,
  BP_FEDERATION_NAME,
  getOrCreateSeed,
  SeedNeedsRecoveryCode,
  SeedNeedsRestoreConfirmation,
  cachedSeedRequiresFederationRecovery,
  markCachedSeedFederationJoined,
  clearSeedCache,
  isTestnetMode,
  preloadRealWalletRuntime,
  armBrowserWalletRecoveryForDiagnostics,
  resetLocalFedimintWallet,
  drainPendingRedemptions,
  stashPendingFunding,
  assertNoPendingFunding,
  markPendingFundingPublishAttempted,
  assertPendingFundingWritable,
  clearPendingFunding,
  drainPendingFundings,
  clearPendingNativeLockIfIntent,
  drainPendingNativeLocks,
  getPendingNativeLock,
  stashNativeLockIntent,
  hashNotes,
  checkAndMaybeRepublishSeed,
  getActiveInvite,
  setActiveInvite,
  clearActiveInvite,
  shouldReconcileFederation,
  federationNameForInvite,
  deriveCreateFedTags,
  closingFederation,
  closingDateLabel,
  federationHasClosed,
  effectiveCreateFederationId,
  expectedFederationIdForInvite,
  arbiterFederationStorageScope,
  getArbiterFederationRoute,
  listArbiterFederationRoutes,
  rememberArbiterFederationRoute,
  forgetUnjoinedFederationRoute,
  generateFediEcash,
  receiveFediEcash,
  hasFediInternalEcash,
  hasFediInternalGenerateEcash,
} from "../fedimint/index.js";
import { Capacitor } from "@capacitor/core";
import type { InvoiceGatewayInfo, LnReceiveStateKind, OnchainInfo } from "../fedimint/index.js";
import {
  clearPendingRedemption,
  listPendingRedemptions,
  markPendingRedemptionsProbedDead,
  markPendingRedemptionCredited,
  recordBearerProbe,
  recordConsumedUncreditedNote,
  stashPendingRedemption,
} from "../fedimint/pending-redemptions.js";
import {
  assertEcashExportWritable,
  clearEcashExport,
  getEcashExport,
  markClaimEcashExportPublished,
  stashEcashExport,
} from "../payments/ecash-exports.js";
import {
  isBrowserRemoteBridgeMode,
  isNativeBridgeModeOn,
} from "../fedimint/native-bridge-adapter.js";
// ── Arbiter bond (sealed v1: single-key timelock COMMITMENT) ──────────────────
import * as btcSigner from "@scure/btc-signer";
import { findBondFundingUtxos, esploraFetcher, defaultEsploraBase, defaultMinConfs, esploraTipHeight, esploraBroadcast, esploraOutspend, esploraRecommendedFeeRate, esploraRequiredFeeRate, capSettlementFeeRate, type EsploraFetch } from "../bond-multisig/fund-watcher.js";
import { verifyBondLineage, tenureStartHeight } from "../bond-multisig/bond-lineage.js";
import { deriveEscrowSigningKey, resolveFundingPlan, verifyFunding, buildOnchainLockTerms } from "../bond-multisig/onchain-escrow-funding.js";
import { DISPUTE_CSV_BLOCKS, REFUND_CLTV_BLOCKS, ESCROW_NETWORK, ESCROW_NETWORK_LABEL, buildOnchainEscrow } from "../bond-multisig/onchain-escrow.js";
import { buildSettlementPsbt, finalizeSettlement, coSignSettlement, disputeWindow, verifySettlementPsbt, settlementFeeCeilingSats, type SettlementCheck } from "../bond-multisig/onchain-escrow-settle.js";
import { readHeldLeftovers as readHeldLeftoversFrom, type HeldLeftovers } from "../payments/held-leftovers.js";
import { listPendingRedemptionsStrict } from "../fedimint/pending-redemptions.js";
import { listPendingFundingsStrict } from "../fedimint/pending-fundings.js";
import { hasFediInternalReceiveEcash } from "../fedimint/fedi-internal.js";
import { aggregateOnchainPayoutBalance, buildOnchainPayoutSweep, payoutCandidateFor, payoutCandidatesFor, scanOnchainPayout, type OnchainPayout } from "../bond-multisig/onchain-payout-wallet.js";
import { getWinner } from "../escrow-engine/state-machine.js";
import { adoptedExpectedSettlementTxid, adoptedSettlementTxid, finalArbiterSettlementProof, finalCoopSettlementProof, finalizableArbiterSettlement, finalizableCoopSettlement, hasValidSettlementSignatureForRole, selectVerifiedArbiterSettlement, selectVerifiedCoopSettlement, settlementBuildFeeSats, settlementUnsignedId, signingKeyMatchesRole } from "../escrow-engine/onchain-settlement-transport.js";
import {
  buildCommitmentBond,
  buildBondRolloverTx,
  buildReclaimTx,
  buildKeyPathSweepTx,
  deriveBondSigningKey,
  estimateReclaimFeeSats,
  estimateKeyPathSweepFeeSats,
  resolveReclaimDestination,
  MIN_COMMITMENT_TERM_BLOCKS,
  DEFAULT_RECLAIM_FEE_RATE,
  type CommitmentReclaimDestination,
  type ReclaimDestinationChoice,
} from "../bond-multisig/commitment-bond.js";
import { buildBondAnnouncementEvent, readCommunityBondEvents, communityBondFilters, selectLatestAnnouncements, groupLatestAnnouncementsByCommunity, verifyBondAnnouncement, ARBITER_BOND_ANNOUNCEMENT_KIND, MAX_LINEAGE_HOPS, type BondLineage, type BondLineageHop, type BondRole, type VerifiedBond } from "../bond-multisig/bond-announcement.js";
import {
  ARBITER_FAULT_KIND,
  excludedArbitersNow,
  parseArbiterFaultEvent,
  selectArbiterFaultPairs,
} from "../arbiters/arbiter-fault.js";

/** Bound on chain fetches triggered by one fault-attestation read, so a flood
 *  of fabricated escrow ids can't turn a CREATE into a hundred loads. */
const FAULT_VERIFY_TRADE_CAP = 12;
import {
  readCachedBondedArbiterCounts,
  readCachedCommunityBonds,
  writeCachedBondedArbiterCounts,
  writeCachedCommunityBonds,
} from "../arbiters/bonded-pool-cache.js";
import { bondedArbitersForCommunity } from "../arbiters/live-chama.js";
import { getCommitmentBond, upsertCommitmentBond, listCommitmentBonds, listCommitmentBondsStrict, newBondId } from "../bond-multisig/commitment-store.js";
import { MAINNET as BOND_NETWORK } from "../bond-multisig/multisig.js";
import { hexToBytes, bytesToHex as msBytesToHexLocal } from "@noble/hashes/utils.js";
import { computeChamaLiveness, type ChamaLiveness, type RatingSummary as LivenessRatingSummary } from "../arbiters/live-chama.js";
import {
  getPayoutRecord,
  recordPayoutIntent,
  recordPayoutSubmitted,
  markPayoutSettled,
  clearPayoutRecord,
  assertPayoutJournalWritable,
  assertPayoutJournalReadable,
  PAY_RECONCILE_SINCE_MARGIN_MS,
} from "../payments/payout-journal.js";
import {
  getUserCommunitySlug,
  getUserCommunitySlugRaw,
  setUserCommunitySlug,
  setLastHomeHint,
} from "../communities/storage.js";
import { COMMUNITY_REGISTRY, getCommunityBySlug, type Community } from "../communities/registry.js";
import {
  sendCommunityRequestToGlobalArbiters,
  type CommunityRequestInput,
  type CommunityRequestSendResult,
} from "../communities/community-request.js";
import {
  buildArbiterRosterEvent,
  fetchAndCacheCommunityRoster,
  resolveRosterAuthority,
  writeCachedRosterEvent,
} from "../arbiters/roster.js";
import {
  ARBITER_APPLICATION_KIND,
  buildArbiterApplicationEvent,
  collectArbiterApplications,
} from "../arbiters/applications.js";
import { circleLockContextFor } from "../chama/lock-notify.js";
import { maybeNotifyTransition, maybeNotifyChatMessage, maybeNotifyBuyerInterest, maybeNotifyNewListing, maybeNotifySavedIntentMatch, maybeSendTradeDms } from "../notifications/notify-service.js";
import { makeChainEventTagger, seedOpenTradeWatches } from "../notifications/watch-tags.js";
import {
  RATING_KIND,
  buildRatingEvent,
  parseRatingEvent,
  aggregateVerifiedRatings,
  type RatingThumb,
  type AggregateRatings,
} from "../reputation/ratings.js";
import { DEFAULT_RELAYS } from "../escrow-engine/default-relays.js";
import {
  recordHydrateRun,
  type HydrateIdDiag,
} from "../escrow-engine/discovery-diagnostics.js";
import { isSimModeOn } from "../sim/simMode.js";
import { hydrateSavedNwcConnections } from "../payments/nwc-connections.js";
import { sealedArchive, sealedDelete, sealedGet, sealedSet, sealedStoreAvailable } from "../storage/sealed-store.js";
import {
  federationIdForInvite,
  federationIdForRememberedInvite,
  inviteToRemember,
  knownFederationIdForInvite,
  parkedInviteFor,
  planBrowserDrift,
  planBrowserWalletScope,
  rememberRouteOrThrow,
  routeAfterJoin,
  scopeForFederation,
  scopeHoldsParkedWallet,
  walletDrifted,
} from "../fedimint/federation-parking.js";
import { addOrTouchPayoutDestination } from "../payments/payout-destinations.js";
import { payInvoiceWithNwc } from "../payments/nwc.js";
import { balanceBlocksFederationSwitch } from "../payments/lightning-fees.js";

/** Test/sandbox-only CREATE expiry override (see the createEscrow call site).
 *  Returns null unless chama_create_expiry_seconds holds a sane number. */
function readCreateExpiryOverride(): number | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem("chama_create_expiry_seconds");
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 300 && n <= 30 * 86400 ? Math.floor(n) : null;
  } catch {
    return null;
  }
}

/** v2.3 power-user substitution-grace override (parallels the CREATE expiry
 *  override). Committed into the LOCK so it's consensus-safe — every client
 *  replays the same eligibility moment. Returns null unless
 *  chama_substitution_grace_seconds holds a value in [0, 4h]; the reducer
 *  clamps again, so this is just the device-side sanity gate. Lets a tester
 *  drive short backup floors without waiting hours. */
function readSubstitutionGraceOverride(): number | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem("chama_substitution_grace_seconds");
    if (raw === null || raw === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 && n <= 4 * 3600 ? Math.floor(n) : null;
  } catch {
    return null;
  }
}
import { buildChamaOperationMeta, type ChamaOperationMeta } from "../payments/sats-trace.js";
import {
  computeArbiterPremium,
  hasOwnPremiumNote,
  selectPremiumProbeLoads,
  PREMIUM_SPEND_TRY_CANCEL_SECS,
} from "../arbiters/arbiter-premium.js";
import {
  hasPremiumOutboxRecord,
  recordPremiumSending,
  recordPremiumPaid,
  clearPremiumSending,
  isEarningSettled,
  recordEarningRedeemed,
  recordEarningAttemptFailed,
} from "../arbiters/arbiter-earnings.js";
import { syncArbiterEarnings } from "../arbiters/arbiter-earnings-sync.js";
import {
  MIN_REAL_ATOMIC_FUNDING_MSATS,
  minimumAtomicFundingMessage,
  minimumRealFundingMsatsForMethod,
  minimumLightningFundingMessage,
} from "../payments/funding-limits.js";
import { setLocalStorageUserScope } from "../storage/user-scope.js";
import { worldScopedKey } from "../sim/sim-partition.js";
import { reconcileIdentity } from "../storage/identity-pin.js";
import { extractNostrProfileName, mergeProfileNameContent, type NostrProfileNameMap } from "../ui/nostr-profiles.js";

/** The sandbox never publishes a Nostr profile: profiles are shared with the
 *  real app, and a sandbox rename (or a read that found nothing) would
 *  overwrite the person's real name, picture and lightning address. The
 *  change stays on this device; callers show "saved here, not published". */
function refuseSandboxProfilePublish(): void {
  if (isSimModeOn()) throw new Error("Sandbox: profile changes stay on this device and are never published");
}


/** Shared with the UI so "we dropped it" and "here is why it won't open" can
 *  never drift apart (src/escrow-engine/expired-listing.ts). */
const isExpiredUnfundedEscrow = (state: EscrowState, owner?: string | null) =>
  isExpiredUnfundedListing(state) && !keepLapsedOfferForPresence(state, owner);

/** Max simultaneous loadEscrow re-heals. The Fedi webview enforces a low
 *  per-connection subscription cap; a flood of ~12 concurrent #d fetches trips
 *  it and most come back null/partial (field-proven). A small pool keeps every
 *  fetch under the cap; paired with the EOSE-quorum (~300ms/fetch) it still
 *  clears a dozen trades in ~1–2s. */
const HEAL_CONCURRENCY = 3;

/** Run `worker` over `items` with at most `limit` in flight at once, returning
 *  results in input order. A bounded alternative to Promise.all for work that
 *  would otherwise flood a constrained transport (the Fedi webview's WS sub
 *  cap). `limit` lanes each pull the next index and process sequentially. */
async function mapPool<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) {
      results[i] = await worker(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, lane));
  return results;
}

/** Stable-partition known home-community trades to the front of hydration.
 * Unknown trades retain their order and are discovered normally; this only
 * makes the user's own Chama usable sooner without exposing hydration UI. */
function prioritizeHomeCommunity<T extends string | { id: string }>(
  items: T[],
  client: EscrowClient,
): void {
  const home = getUserCommunitySlugRaw();
  if (!home || items.length < 2) return;
  const indexedCommunity = new Map(listTradeIndex().map(entry => [entry.id, entry.community]));
  const idFor = (item: T) => typeof item === "string" ? item : item.id;
  const isHome = (item: T) => {
    const id = idFor(item);
    return (client.getState(id)?.community ?? indexedCommunity.get(id) ?? null) === home;
  };
  const homeItems = items.filter(isHome);
  const otherItems = items.filter(item => !isHome(item));
  items.splice(0, items.length, ...homeItems, ...otherItems);
}

/**
 * Active relay discovery → hydrate. Asks the relays for every escrow ID this
 * npub took part in (EscrowClient.discoverMyEscrowIds: events it authored ∪
 * events tagging it), then loadEscrow()s each *new* one so "My Trades"
 * rebuilds itself from relays even after a localStorage wipe or on a fresh
 * install. Union-only: discovered IDs are ADDED to the saved list, never
 * pruned — a relay briefly missing an event must never delete a known trade.
 * The forgotten-denylist still hides what the user hid. Returns how many new
 * trades were hydrated. Best-effort throughout — one bad relay/ID can't blank
 * the list. Used by connect() (background) and the manual refresh action.
 */
async function discoverAndLoadMyTrades(
  client: EscrowClient,
  pubkey: string,
  forgottenIds: Set<string>,
): Promise<number> {
  let added = 0;
  try {
    const ids = await client.discoverMyEscrowIds(pubkey);
    const known = new Set(getSavedEscrowIds(pubkey));

    // Round 3b fix (a): RE-HEAL, don't just hydrate-new. The old code only
    // loaded brand-new ids (`fresh = !known && !forgotten`), so a KNOWN trade
    // stuck at a stale LOCKED/EXPIRED state never re-fetched its
    // RESOLVE/COMPLETE tail — Refresh couldn't help it (the bug round 3 found:
    // 15 ids discovered, 0 healed). Now we re-loadEscrow every discovered,
    // non-forgotten id that isn't SETTLED (see isSettledStatus — COMPLETED /
    // CANCELLED only; EXPIRED, LOCKED, APPROVED, CLAIMED all re-fetch).
    // loadEscrow's isPartialReplayDowngrade guard (escrow-client.ts) makes the
    // re-fetch safe: a partial relay history can't downgrade a good cached
    // state, and a terminal incoming (COMPLETED) always wins — so a stuck
    // EXPIRED/LOCKED trade heals to COMPLETED while settled trades skip for
    // efficiency.
    const idDiags: HydrateIdDiag[] = [];
    let knownCount = 0;
    let forgottenCount = 0;
    let freshCount = 0;
    const toHeal: { id: string; wasKnown: boolean }[] = [];
    for (const id of ids) {
      const wasKnown = known.has(id);
      // Never skip a relay-discovered id solely because this device once saw
      // it expire unfunded. A buyer can act on that still-relay-visible listing
      // later; JOIN/LOCK/COMPLETE must be allowed to overturn the local marker.
      if (forgottenIds.has(id)) {
        forgottenCount++;
        idDiags.push({ id, cls: "forgotten", outcome: "(forgotten — skipped)" });
        continue;
      }
      if (wasKnown) knownCount++; else freshCount++;
      const st = client.getState(id);
      if (st && isSettledStatus(st.status)) {
        // Settled — nothing to heal. Skip the fetch.
        idDiags.push({
          id, cls: wasKnown ? "known" : "fresh",
          outcome: `settled:${st.status} (skipped)`, terminal: true,
        });
      } else {
        toHeal.push({ id, wasKnown });
      }
    }

    if (toHeal.length === 0) {
      recordHydrateRun({
        at: Date.now(), pubkey, discovered: ids.length,
        knownCount, forgottenCount, freshCount, added: 0, ids: idDiags,
      });
      return 0;
    }

    prioritizeHomeCommunity(toHeal, client);
    const capped = toHeal.slice(0, MAX_SAVED_ESCROW_IDS);
    const overCap = toHeal.slice(MAX_SAVED_ESCROW_IDS);
    // Persist pointers first (union-only, idempotent via saveEscrowId's dedup)
    // so a heal that races a slow relay still survives to the next open.
    for (const { id } of capped) saveEscrowId(id, pubkey);
    console.log(`[chama] discovery: healing ${capped.length} non-terminal trade(s) (${freshCount} new) of ${ids.length} discovered`);

    // BOUNDED concurrency — NOT an unbounded Promise.all. Field-proven: a
    // Promise.all flood of ~12 loadEscrow (= ~12 simultaneous #d fetches) trips
    // the Fedi webview's per-connection subscription limits, so most fetches
    // come back null/partial (the same trade that returns a full 9-event chain
    // solo was load-null at 12-at-once). Now that the EOSE-quorum makes each
    // fetchEscrowEvents ~300ms instead of 8s, a small pool of HEAL_CONCURRENCY
    // clears a dozen trades in ~1–2s with zero flood. Stragglers that still
    // land partial self-heal via loadEscrow's completeness retry.
    const results = await mapPool(capped, HEAL_CONCURRENCY, async ({ id, wasKnown }) => {
      const cls: HydrateIdDiag["cls"] = wasKnown ? "known" : "fresh";
      try {
        const loaded = await client.loadEscrow(id);
        if (loaded && isExpiredUnfundedEscrow(loaded, pubkey)) {
          // Genuinely never-funded + past expiry (status CREATED) — drop it.
          // A stuck EXPIRED/LOCKED trade is NOT CREATED, so this never eats a
          // real trade being healed. `done` — nothing to retry.
          (client as any).states?.delete?.(id);
          (client as any).rawEvents?.delete?.(id);
          rememberExpiredUnfundedId(id, pubkey);
          return {
            id, wasKnown, done: true,
            diag: { id, cls, outcome: `discarded:expired-unfunded (was ${loaded.status})`, discarded: true, terminal: isHydrateTerminal(loaded.status) } as HydrateIdDiag,
          };
        }
        if (loaded) {
          // `done` only when truly settled; a non-settled load may be a
          // contention-truncated chain → eligible for the sequential tail.
          return {
            id, wasKnown, done: isSettledStatus(loaded.status),
            diag: { id, cls, outcome: `loaded:${loaded.status}`, terminal: isHydrateTerminal(loaded.status) } as HydrateIdDiag,
          };
        }
        return { id, wasKnown, done: false, diag: { id, cls, outcome: "load-null" } as HydrateIdDiag };
      } catch (e) {
        console.debug(`[chama] discovery: could not load ${id}:`, e);
        return {
          id, wasKnown, done: false,
          diag: { id, cls, outcome: `load-failed:${((e as any)?.message || String(e)).slice(0, 60)}` } as HydrateIdDiag,
        };
      }
    });
    // Index each id's diag row so the sequential tail can rewrite a straggler.
    const diagIndex = new Map<string, number>();
    for (const r of results) {
      diagIndex.set(r.id, idDiags.length);
      idDiags.push(r.diag);
    }

    // Sequential tail (round 3b step 3): the pool still truncates some #d
    // fetches under contention. Re-load every trade STILL non-truly-terminal
    // ONE AT A TIME — by here the pool has drained, so each fetch is fully
    // uncontended and pulls the complete chain (proven: a solo #d probe returns
    // the full chain → COMPLETED where the parallel batch dropped it). Each
    // reload also gets loadEscrow's (now relay-count-independent) completeness
    // retry. Discards + already-settled trades are `done` and skipped.
    for (const r of results) {
      if (r.done) continue;
      try {
        const reloaded = await client.loadEscrow(r.id);
        const cls: HydrateIdDiag["cls"] = r.wasKnown ? "known" : "fresh";
        const expiredUnfunded = !!reloaded && isExpiredUnfundedEscrow(reloaded, pubkey);
        if (expiredUnfunded) {
          (client as any).states?.delete?.(r.id);
          (client as any).rawEvents?.delete?.(r.id);
          rememberExpiredUnfundedId(r.id, pubkey);
        }
        const updated: HydrateIdDiag = !reloaded
          ? { id: r.id, cls, outcome: "load-null [seq]" }
          : expiredUnfunded
            ? { id: r.id, cls, outcome: `discarded:expired-unfunded (was ${reloaded.status}) [seq]`, discarded: true, terminal: isHydrateTerminal(reloaded.status) }
            : { id: r.id, cls, outcome: `loaded:${reloaded.status} [seq]`, terminal: isHydrateTerminal(reloaded.status) };
        const idx = diagIndex.get(r.id);
        if (idx !== undefined) idDiags[idx] = updated;
      } catch (e) {
        console.debug(`[chama] discovery: sequential reload failed ${r.id}:`, e);
      }
      // Give rendering/input a turn between historical replay jobs. Without
      // this, a large recovered account can monopolize Chrome's main thread
      // long enough to trigger its "Page Unresponsive" dialog.
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }

    for (const { id, wasKnown } of overCap) {
      idDiags.push({ id, cls: wasKnown ? "known" : "fresh", outcome: "(over cap — not attempted)" });
    }
    // `added` = genuinely-new (fresh) trades that ended up loaded after BOTH
    // passes, for the "Found N from relays" toast. Computed from final diags so
    // a fresh trade that only came in on the sequential tail still counts.
    added = idDiags.filter(d => d.cls === "fresh" && d.outcome.startsWith("loaded:")).length;
    recordHydrateRun({
      at: Date.now(), pubkey, discovered: ids.length,
      knownCount, forgottenCount, freshCount, added, ids: idDiags,
    });
  } catch (e) {
    console.debug("[chama] discovery failed:", e);
  }
  return added;
}

/** Round 3b fix (a) heal gate: a trade is SETTLED — nothing left to heal —
 *  only when COMPLETED or CANCELLED. EXPIRED is deliberately NOT settled: a
 *  trade stuck at EXPIRED whose RESOLVE/COMPLETE tail lived on a relay we
 *  hadn't fetched must re-load. This is intentionally NARROWER than the
 *  engine's isTerminalStatus (which counts EXPIRED as terminal) — that breadth
 *  is exactly what kept these trades from ever re-healing. */
function isSettledStatus(status: EscrowStatus): boolean {
  return status === EscrowStatus.COMPLETED || status === EscrowStatus.CANCELLED;
}

/** Mirror of EscrowClient.isTerminalStatus (COMPLETED / CANCELLED / EXPIRED) —
 *  used only to set the hydrate diagnostic's `terminal` flag for display. */
function isHydrateTerminal(status: EscrowStatus): boolean {
  return status === EscrowStatus.COMPLETED
    || status === EscrowStatus.CANCELLED
    || status === EscrowStatus.EXPIRED;
}

// ── Hook state ────────────────────────────────────────────────────────────

/**
 * Phases of a claim operation as seen by the UI.
 *
 * `submitted`  — user tapped claim, the bridge call is running.
 * `watching`   — the bridge call rejected with a probably-transient error,
 *                but the federation may still be processing. We're polling
 *                balance for up to 120s to see if sats actually arrive.
 * `success`    — either the bridge resolved cleanly, or the watchdog saw
 *                the balance go up by the expected amount.
 * `timeout`    — 120s elapsed during watching and balance didn't move
 *                enough. The sats may still arrive later; we just stopped
 *                watching. Not a red-toast failure.
 * `failure`    — a genuine hard error (hash mismatch, state precondition
 *                failed, etc.). Safe to show as red.
 */
export type ClaimPhase =
  | { phase: "submitted"; escrowId: string }
  | { phase: "watching"; escrowId: string; reason: string }
  | { phase: "success"; escrowId: string; deltaMsats: number; viaWatchdog: boolean }
  | { phase: "timeout"; escrowId: string }
  | { phase: "failure"; escrowId: string; reason: string };

export interface FedimintState {
  /** Wallet initialized (WASM loaded, transport ready) */
  initialized: boolean;
  /** Joined a federation */
  joined: boolean;
  /** Active federation ID (hex) */
  federationId: string | null;
  /** Human-friendly federation name for display */
  federationName: string;
  /** Whether the user is on a custom (non-default) federation */
  isCustom: boolean;
  /** Balance in msats */
  balanceMsats: number;
  /** True while init/join/fund operations are in flight */
  busy: boolean;
  /** Latest Fedimint error (separate from escrow error) */
  error: string | null;
  /**
   * PR 5: cached federation health probe result.
   * `true`  = last probe succeeded (or last join/switch succeeded — that
   *           also proves reachability).
   * `false` = last probe failed; receive operations should refuse until
   *           a fresh probe succeeds.
   * `null`  = no probe yet (e.g. just after fresh init, before first
   *           receive). Receive ops trigger a fresh probe in this case.
   */
  lastHealthOk: boolean | null;
  /** PR 5: ms-since-epoch of the last probe. Used for the 30s cache TTL. */
  lastHealthAt: number | null;
  /**
   * v0.3.1 Phase 3: cold-boot federation probe state.
   *
   * Starts after a successful init/switch without delaying navigation.
   * Runs once per init and eliminates the
   * "compose-then-fail-at-lock" UX where the user only discovers fed
   * unreachability after 90 seconds of trade composition.
   *
   *   "pending" — probe1 has not yet completed. Initial state on app
   *                load; brief transient state between initFedimint
   *                resolving and probe1 result. Action surfaces are
   *                NOT gated on pending (only on failed).
   *   "ok"      — probe1 succeeded this session. Lock + Claim actions
   *                are unblocked.
   *   "failed"  — probe1 threw. ChamaBar surfaces "⚠ Chama unreachable
   *                · Reconnect →"; Fund + Claim buttons render
   *                disabled with the "Federation unreachable" subtitle.
   *
   * Reset to "pending" at the start of each initFedimint() call; set
   * to "ok"/"failed" after the post-init probe resolves. The Phase 1
   * probeFederation() action also updates this state, so the
   * claim-bridge-threw Try-Again flow naturally unblocks the boot
   * gate on a successful retry.
   *
   * If initFedimint() itself throws (init failed), the probe never
   * runs and bootProbeState stays "pending" — but fedimint.joined is
   * false in that case, so the existing not-joined Reconnect surface
   * in ChamaBar handles UX, not the new unreachable variant.
   */
  bootProbeState: "pending" | "ok" | "failed";
  /** The last attempt to read the balance failed, so `balanceMsats` may be
   *  stale (0 on a fresh open). "Can't read" is never "none": Home says so
   *  instead of showing nothing. Cleared by any successful balance update. */
  balanceReadFailed?: boolean;
}

export interface UseEscrowState {
  /** Extension secrets must be opened by a user action, never boot. */
  signerNeedsUserAction?: boolean;
  seedRecovery?: { pubkey: string; needsCode: boolean; requireRestoreConfirmation: boolean } | null;
  /** Whether the client is connected to relays */
  connected: boolean;
  /** User's Nostr pubkey (hex) */
  pubkey: string | null;
  /** All loaded escrow states */
  escrows: Map<string, EscrowState>;
  reloadingEscrows: Set<string>;
  onchainObservations?: ReadonlyMap<string, OnchainObservation>;
  /** Relay connection statuses */
  relayStatuses: Map<string, string>;
  /** Number of connected relays */
  connectedRelays: number;
  /** Latest error */
  error: string | null;
  /** Loading state */
  loading: boolean;
  /** Browse has connected but is still verifying public listing chains. */
  publicListingsLoading: boolean;
  /** Saved + relay-discovered participant trades are still being hydrated.
   *  Global money/attention pills must not summarize this partial set. */
  myTradesLoading: boolean;
  /** Increments when the local earnings view changes or relay receipts merge. */
  earningsRevision: number;
  /** Fedimint wallet state */
  fedimint: FedimintState;
  /**
   * v0.6.5: true while runFundAndLock is mid-flight (between
   * creating-invoice and a terminal phase). Drives the funding-
   * operation gate that replaces the old one-trade-at-a-time block:
   * Fund taps grey out, but Create + Browse remain open. Suppresses
   * the recovery banner so the atomic flow owns the transient balance.
   */
  fundingInProgress: boolean;
  /**
   * v0.6.5: true while runClaimAndPayout is between claim and the
   * outbound LN send. Suppresses the recovery banner — the claim
   * flow owns the redeemed balance until the sweep completes.
   */
  claimPayoutInProgress: boolean;
}

export interface UseEscrowActions {
  dismissSeedRecovery: () => void;
  unlockSeedBackup: (code: string, confirmed: boolean) => Promise<void>;
  /** Connect to relays and initialize signer */
  connect: () => Promise<void>;
  /** Return the active local signer's recovery key only when that signer
   * explicitly supports export. NIP-07/NIP-46/Fedi signers return null. */
  inspectFederation: (invite: string) => Promise<FederationInspection>;
  exportActiveRecoveryKey: () => Promise<string | null>;
  /** Disconnect from relays */
  disconnect: () => void;
  /** Force-reconnect backed-off/abandoned relays and re-arm My-Trades
   *  discovery — the recovery lever behind the in-app "Reconnect" control. */
  recoverRelays: () => void;
  /** Create a new escrow trade */
  createEscrow: EscrowClient["createEscrow"];
  createChamaShare: EscrowClient["createChamaShare"];
  loadCircle: (parentId: string) => Promise<void>;
  /** Create a NIP-98 Authorization header for the authenticated photo host. */
  authorizeImageUpload: (url: string, method: "POST") => Promise<string>;
  /** Join an existing escrow as buyer or arbiter; menu buyers can later
   *  re-publish JOIN with selectedItems to save their order. */
  joinEscrow: (
    escrowId: string,
    role: Role,
    opts?: { selectedItems?: SelectedMenuItem[]; amountMsats?: number; orderFinalized?: boolean },
  ) => Promise<EscrowState>;
  /**
   * Lock ecash into 2-of-3 SSS escrow.
   * Atomic-funding flow: triggered as a side-effect of payment landing.
   *   spendNotes → Shamir split → NIP-44 encrypt shares → publish LOCK
   * The LOCK event self-describes buyer + arbiter; no prior READY ceremony.
   *
   * PR 3: optional savedHandleId names which of the seller's saved
   * payment handles to reveal in the LOCK payload. Bridge resolves
   * to cleartext at lock time. Omit for non-fiat trades.
   */
  lockAndPublish: (escrowId: string, opts?: {
    savedHandleId?: string;
    paymentDetailsInChat?: boolean;
    selectedItems?: SelectedMenuItem[];
  }) => Promise<EscrowState>;
  /** Cast a vote */
  vote: (escrowId: string, outcome: Outcome, payoutAddress?: string) => Promise<EscrowState>;
  /**
   * Claim ecash as the winner — leaves sats in the user's Chama wallet.
   * Runs the full real-Fedimint flow:
   *   decrypt shares → Shamir combine → verify hash → redeemEcash → publish CLAIM
   *
   * v0.3.0: production code paths must use claimAndPayout, which
   * additionally dispatches an outbound Lightning payment to a
   * user-chosen destination. claimAndRedeem leaves sats orphaned in
   * the user's local Chama (Pillar 2.1 Option B violation). It stays
   * exported as a building block for claimAndPayout and for Sandbox-
   * mode testing. Phase 5 will demote this to Sandbox-only by gating
   * its production callsites; do NOT add new direct callers.
   */
  claimAndRedeem: (escrowId: string) => Promise<EscrowState>;
  /**
   * v0.3.0 Phase 3 — atomic claim-and-payout. Composes
   *   claimAndRedeem → wait-for-balance → payInvoice → optional handle save
   * into one user-facing flow. The user picks a destination via
   * DestinationPicker; this action carries it through to settlement.
   * The user never holds an intermediate balance (Pillar 2.1 Option B,
   * send side).
   *
   * Resolves with the terminal kind — never throws. Failure modes are
   * split for the recovery banner UX:
   *   claim-failed   — claim threw hard; no orphan
   *   claim-pending  — claim returned but balance hasn't landed in 60s;
   *                    pending redemption stash remains for boot retry
   *   payout-failed  — claim landed but LN send failed; orphan balance
   *                    (recovery banner is the next stop)
   *   done           — payout sent
   */
  claimAndPayout: (
    escrowId: string,
    args: {
      bolt11?: string;
      onchainAddress?: string;
      payoutKind?: "lightning" | "onchain" | "ecash";
      expectedDeltaMsats: number;
      saveAfter: boolean;
      addressUsed?: string;
      onPhase: (phase: import("../payments/claim-and-payout.js").ClaimAndPayoutPhase) => void;
    },
  ) => Promise<import("../payments/claim-and-payout.js").ClaimAndPayoutTerminal>;
  /** Finish a claim-backed bearer export only after the user explicitly
   *  confirms it was imported. COMPLETE is best-effort; the local bearer
   *  recovery copy is then cleared. */
  confirmClaimEcashExport: (escrowId: string) => Promise<void>;
  /** R3-1b: re-attach to a submitted payout and complete the trade if it
   *  settled (no re-pay). For re-opening a trade stuck on CLAIMED. */
  reattachPayout: (escrowId: string) => Promise<void>;
  /** Task #53 E1: pay my 0.25% arbiter-insurance premium on a COMPLETED
   *  trade with a bonded seated arbiter. Idempotent (durable outbox
   *  record, V7-style pre-spend intent), respects the decline record;
   *  sim/testnet no-op. Fail-soft — never throws. */
  payArbiterPremium: (escrowId: string) => Promise<void>;
  /** Task #53 E1 arbiter side: decrypt + redeem any premium notes on this
   *  trade addressed to me; records the earnings ledger. Fail-soft. */
  redeemArbiterPremiums: (escrowId: string) => Promise<void>;
  /** Task #62 arbiter redeem-probe: relay-probe kind-38113 premiums
   *  #p-tagged to me, loadEscrow the trades whose notes aren't loaded (a
   *  settled trade is unwatched + discovery-skipped, so a premium
   *  published after settlement never reaches a passive arbiter's state
   *  otherwise), then redeem. Fail-soft; sim/testnet no-op. */
  probeArbiterPremiums: () => Promise<void>;
  /** Release a subscription period */
  releasePeriod: (escrowId: string, periodIndex: number) => Promise<EscrowState>;
  /** Send a chat message */
  sendChat: (
    escrowId: string,
    message: string | { message: string; attachments?: ChatImageAttachment[] },
  ) => Promise<void>;
  /** Cancel a trade (initiator only, pre-lock) */
  cancel: (escrowId: string, reason?: string) => Promise<EscrowState>;
  /** Load an escrow from relays by ID. `repairFromCache` is for EXPLICIT opens
   *  only (an archived-trade tap, a deep link): it lets a chain the relays
   *  can't complete be rebuilt from this device's durable cache, at the cost
   *  of an IndexedDB read + a second replay pass. Never pass it from boot
   *  discovery or background sweeps. */
  loadEscrow: (
    escrowId: string,
    opts?: { repairFromCache?: boolean; userAction?: boolean; creator?: string },
  ) => Promise<EscrowState | null>;
  /** Why the last loadEscrow of this id returned null (null when it didn't). */
  getLoadFailure: (escrowId: string) => LoadFailure | null;
  /** A live app saw this trade only as sandbox events (see EscrowClient). */
  sawSandboxTrade: (escrowId: string) => boolean;
  /** Heal a trade in BOTH directions: pull the latest chain in from relays
   *  (re-fetch + merge + replay, so a stale local state catches up to a
   *  counterparty's RESOLVE/COMPLETE), then re-broadcast our cached chain out
   *  so a counterparty missing our events recovers too. Returns how many of
   *  our cached events landed. */
  rebroadcastEscrow: (escrowId: string) => Promise<{ published: number; total: number }>;
  /** Manually re-run active relay discovery for the signed-in npub and hydrate
   *  any of its trades missing from the local list (the same self-healing path
   *  that runs at connect). Returns how many trades were added. */
  refreshMyTrades: () => Promise<number>;
  /** INSTRUMENT-FIRST (Fedi round 3): pubkey-independent transport control —
   *  fetch one known escrow by `#d` over the same fetch path discovery uses
   *  and return the per-relay probe anatomy. Used by the on-device debug card
   *  to separate a wrong query key (candidate 1) from blocked transport
   *  (candidate 2) without touching the signer. */
  probeFetchById: (escrowId: string) => Promise<import("../escrow-engine/discovery-diagnostics.js").FetchLegDiag>;
  /** Forget a trade locally (drop saved pointer + hide from the list). Safe:
   *  money stays in escrow and the trade is re-loadable by ID. */
  forgetEscrow: (escrowId: string) => void;
  /** #7 multi-unit storefront: spawn a CHILD purchase escrow for `quantity`
   *  units of a multi-unit parent listing and return it (the buyer then locks
   *  the child via the normal flow). */
  purchaseFromListing: (parent: EscrowState, quantity: number) => Promise<{ escrowId: string; state: EscrowState }>;
  /** Store permanence (#49) Tier 1: re-publish an identical CREATE (fresh 24h
   *  window) for the caller's OWN listing that lapsed WITHOUT ever being funded.
   *  Throws if the listing isn't renewable (not owned / ever funded / not yet
   *  lapsing). Moves no sats — Option B: renewal re-publishes, never transfers. */
  renewListing: (escrowId: string) => Promise<{ escrowId: string; state: EscrowState }>;
  /** A3: edit a live listing by REPLACING it — publish a fresh CREATE with the
   *  new terms, then CANCEL the old. There is no edit event by design (see
   *  listing-edit.ts). Moves no sats; refuses a funded listing or one a buyer
   *  is currently holding. */
  editListing: (
    escrowId: string,
    edits: ListingEdits,
  ) => Promise<{ escrowId: string; state: EscrowState; oldCancelled: boolean }>;
  /** Tranching: publish the next slice of a plan. Re-checks the safety gate
   *  itself — never trusts the UI's copy of it. */
  startNextTranche: (fromEscrowId: string) => Promise<{ escrowId: string; state: EscrowState }>;
  /** v6.0: freeze a signed ecash slice plan and fan out deterministic private children. */
  startEcashSlicePlan: (parentId: string) => Promise<{ parent: EscrowState; children: EscrowState[] }>;
  /** Tier 2.1 — the on-chain escrow plumbing. Every one recomputes the address
   *  locally; none of them trusts a wire-supplied one. */
  myEscrowKey: (escrowId: string) => Promise<{ priv: Uint8Array; xonly: Uint8Array; path: string }>;
  /** Cash trades pass where the cash goes; it is checked and stored before
   *  the deposit address can exist. */
  prepareOnchainFunding: (escrowId: string, opts?: { savedHandleId?: string }) => Promise<void>;
  refundOnchainEscrow: (escrowId: string) => Promise<{ txid: string }>;
  onchainRefundAvailable: (escrowId: string) => Promise<boolean>;
  onchainFundingPlan: (escrowId: string) => ReturnType<typeof resolveFundingPlan>;
  checkOnchainFunding: (escrowId: string) => Promise<{
    depositStatus: "waiting" | "seen" | "confirmed";
    refundVerified?: boolean;
    refundPending?: boolean;
    plan: ReturnType<typeof resolveFundingPlan>;
    verdict: ReturnType<typeof verifyFunding> | null;
  }>;
  publishOnchainLock: (escrowId: string) => Promise<EscrowState>;
  /** Build (if absent), publish, and locally verify the cooperative PSBT. */
  checkOnchainSettlement: (escrowId: string) => Promise<{ psbt: string; check: SettlementCheck; signedByMe: boolean }>;
  fetchPublicConduct: (pubkey: string) => Promise<PublicConductRecord>;
  requestStalledOnchainPayout: (escrowId: string) => Promise<void>;
  prepareOnchainSettlement: (escrowId: string, payoutAddress?: string) => Promise<{ psbt: string; check: SettlementCheck; signedByMe: boolean }>;
  /** Re-verify, add this participant's signature, and publish the revision. */
  signOnchainSettlement: (escrowId: string) => Promise<{ psbt: string; check: SettlementCheck }>;
  /** Finalize/broadcast once two signatures exist, or adopt an observed spend. */
  finalizeOnchainSettlement: (escrowId: string) => Promise<{ status: "waiting" | "broadcast" | "adopted"; txid?: string }>;
  /** Rebuild every winner address from known trades and total its confirmed,
   *  unspent outputs. Survives restarts because addresses derive from trade IDs. */
  scanMyOnchainPayouts: () => Promise<{ payouts: OnchainPayout[]; balanceSats: bigint }>;
  /** M10/6.4.31: the remaining places Chama holds sats, for Home. Never
   *  reads a failed source as empty; those come back in `unchecked`. */
  readHeldLeftovers: () => Promise<HeldLeftovers>;
  /** Sweep one trade's confirmed winner outputs to a user-selected address. */
  sweepOnchainPayout: (escrowId: string, destination: string) => Promise<{
    txid: string; sentSats: bigint; feeSats: bigint;
  }>;
  /** Monthly CBP recurrence: re-publish an identical CREATE for the caller's own
   *  bill-pay listing (bill-pay only, no bond, home-community inherited). Unlike
   *  renewListing it works on funded/settled priors too. Moves no sats. */
  repostRecurringCbp: (escrowId: string) => Promise<{ escrowId: string; state: EscrowState }>;
  /** Fetch self-published kind:0 profile names for visible participants. */
  fetchNostrProfiles: (pubkeys: string[]) => Promise<NostrProfileNameMap>;
  /** Publish the chosen display name as kind 0 (merged into any existing
   *  profile), so a rename travels with the key. */
  publishProfileName: (name: string) => Promise<void>;
  publishProfileAvatar: (avatar: Avatar) => Promise<void>;
  /** Trigger haptic feedback */
  vibrate: (pattern?: number | number[]) => void;

  // ── Fedimint actions ───────────────────────────────────────────────────
  /**
   * Initialize the Fedimint WASM wallet and join a federation.
   * If no invite code is provided, uses the stored custom invite (if any)
   * or falls back to the community-default (which falls back to BP).
   * Idempotent: safe to call multiple times.
   *
   * v0.1.82+: throws `RECONCILE_REFUSED_NONZERO_BALANCE` if the OPFS-bound
   * federation differs from the desired one AND the local wallet holds a
   * Lightning-withdrawable balance (or the balance can't be verified). The
   * UI must surface a destroy-confirm modal before retrying with
   * `{ force: true }`.
   */
  initFedimint: (inviteCode?: string, options?: {
    force?: boolean;
    persistCustom?: boolean;
    allowRecovery?: boolean;
  }) => Promise<void>;
  /**
   * Persist a custom federation invite code for future sessions.
   * Pass empty string to clear and revert to the default.
   * Does NOT automatically re-join — call initFedimint() after if you
   * want to switch federations immediately.
   */
  setCustomInvite: (inviteCode: string) => void;
  /**
   * Create a Lightning invoice to fund the Fedimint wallet.
   * Returns the BOLT11 string for the user to pay from another wallet.
   *
   * v0.6.5: `onReceiveState` (optional) fires on every state
   * transition of the underlying LN receive operation
   * (`created` → `funded` → `awaiting_funds` → `claimed`). The
   * atomic-funding orchestrator uses this to advance the modal UI
   * the moment the gateway acknowledges the HTLC, instead of waiting
   * for the 5s balance poll to notice. v0.6.4 production logs prove
   * this state machine is the source of truth for "did the payment
   * land?" — balance polling is the LOCK-readiness gate, the watch
   * is the UX gate.
   */
  createFundingInvoice: (
    amountMsats: number,
    description?: string,
    onReceiveState?: (kind: LnReceiveStateKind) => void,
    meta?: ChamaOperationMeta,
    /** Reports which Lightning gateway minted the invoice, so the funding UI
     *  can name the route the payer must use. */
    onGateway?: (gateway: InvoiceGatewayInfo) => void,
  ) => Promise<string>;
  /**
   * v0.3.0 atomic funding: compose createFundingInvoice → balance-watcher
   * → lockAndPublish into one user-facing flow. The user pays a BOLT11
   * for exactly the trade amount; the moment ecash mints, LOCK fires
   * automatically. The user never holds an intermediate wallet balance
   * (Pillar 2.1 Option B). AtomicFundingModal renders phase events for
   * granular UI updates; the action resolves with the terminal phase.
   *
   * Resolves with the terminal kind — never throws. Callers branch on
   * the returned kind for post-modal navigation. Per-phase UI lives in
   * the modal via opts.onPhase.
   */
  /** Lock Step 2b: ask for the funding invoice when the Lock hold begins.
   *  Never shown or paid here; the funding flow adopts it or it is abandoned. */
  prepareFundingInvoice: (
    escrowId: string,
    opts: { amountMsats: number; premiumMsats?: number; description: string; savedHandleId?: string; paymentDetailsInChat?: boolean; selectedItems?: SelectedMenuItem[] },
  ) => Promise<void>;
  /** The Lock hold was lifted: mark any prepared invoice abandoned. */
  abandonPreparedFundingInvoice: () => void;
  /** The Lock hold was lifted: cancel a press still checking; keep an invoice
   *  already asked for parked for the next press. */
  releasePreparedFundingInvoice: () => void;
  fundAndLock: (
    escrowId: string,
    opts: {
      amountMsats: number;
      /** E1.1: arbiter-insurance msats folded into the invoice only. */
      premiumMsats?: number;
      description: string;
      fundingMethod?: "lightning" | "onchain" | "nwc" | "ecash" | "balance";
      ecashNotes?: string;
      nwcConnectionString?: string;
      rememberNwc?: boolean;
      savedHandleId?: string;
      paymentDetailsInChat?: boolean;
      selectedItems?: SelectedMenuItem[];
      onPhase: (phase: import("../payments/fund-and-lock.js").FundAndLockPhase) => void;
      signal?: AbortSignal;
    },
  ) => Promise<import("../payments/fund-and-lock.js").FundAndLockTerminal>;
  payInvoice: (bolt11: string, meta?: ChamaOperationMeta) => Promise<string | undefined>;
  /** R3-1: re-attach to a submitted payout and report its terminal outcome
   *  without paying again (recovery-path double-pay guard). */
  awaitPayoutOutcome: (operationId: string) => Promise<"settled" | "refunded" | "unknown">;
  spendNotes: (
    amountMsats: number,
    meta?: ChamaOperationMeta,
    includeInvite?: boolean,
  ) => Promise<string>;
  reclaimRejectedLock: (escrowId: string) => Promise<void>;
  /** #43: take back a withheld funding nobody has accepted yet. */
  withdrawWithheldLock: (escrowId: string) => Promise<void>;
  redeemEcash: (oobNotes: string, meta?: ChamaOperationMeta) => Promise<void>;
  /** 6.0.2 liveness probe. Ask the federation whether a bearer note is live
   *  by TAKING it: `recovered` puts the sats in this balance, `dead` is the
   *  federation's own rejection, `unknown` means change nothing, `foreign`
   *  means another federation holds it. Never throws.
   *
   *  USER-INITIATED ONLY — a live note reissued here is taken back from
   *  whoever was about to claim it. Never poll it, never call it on render. */
  reabsorbBearerNotes: (
    input: import("../fedimint/reabsorb-bearer-notes.js").ReabsorbInput,
  ) => Promise<import("../fedimint/reabsorb-bearer-notes.js").ReabsorbResult>;
  /** Read federation wallet-module onchain fees and confirmation policy. */
  subscribeDeposit: (operationId: string, cb: (progress: import("../fedimint/fedimint-client.js").OnchainDepositProgress) => void) => () => void;
  getLightningGatewayCount: () => Promise<number | null>;
  supportsOnchain: () => boolean;
  getOnchainInfo: () => Promise<OnchainInfo>;
  /**
   * v0.3.1 Phase 1: explicit federation probe. Returns
   * `{ ok: true }` if the federation responds to the standard probe,
   * `{ ok: false, error: msg }` otherwise. Used by the
   * ClaimPayoutModal's retry path on the `claim-bridge-threw`
   * terminal — re-probe before re-dispatch so the user gets a clean
   * "Chama reachable → claim retried" sequence rather than "retry →
   * same error instantly". Never throws.
   */
  probeFederation: () => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Quietly warm the Fedimint/WASM path before a likely funding action. */
  prewarmFunding: () => Promise<void>;
  /** Refresh the current balance from the wallet */
  refreshBalance: () => Promise<void>;
  /** Read and store the current wallet balance. */
  getBalance: () => Promise<number>;
  /** V3 roster keystone: fetch + verify + cache the community's signed
   *  kind:38120 arbiter roster. No-op when the community has no authority
   *  anchor or no client. Safe to fire-and-forget on community changes. */
  refreshCommunityRoster: (community: string) => Promise<void>;
  /** Steward path: build, sign, publish, and cache this community's roster.
   *  Throws when not connected. Authority is enforced by VERIFIERS — an
   *  unauthorized publish is simply ignored by every other client. */
  publishCommunityRoster: (community: string, arbiters: string[]) => Promise<void>;
  /** V3 #74: publish a signed arbiter application (kind:38121) for a
   *  community. Anyone signed-in may apply; the steward reviews. */
  applyAsArbiter: (community: string, statement: string) => Promise<void>;
  /** ⭐ The SEALED v1 bond (single-key timelock COMMITMENT). Post one: derive the
   *  arbiter's OWN bond key, set the term (blocks from the current tip, min
   *  MIN_COMMITMENT_TERM_BLOCKS), build the one-leaf CLTV address, persist. No
   *  cabinet, no custody. Returns the address to fund + the unlock height. */
  createCommitmentBond: (params: { amountSats: bigint; termBlocks: number }) =>
    Promise<{ bondId: string; address: string; lockUntil: number; amountSats: bigint; tipAtCreate: number }>;
  /** Re-scan the bond address for confirmed deposits (ANY amount, every call — a
   *  deposit landing after the first is still recorded) → mark/keep it LOCKED with
   *  the full UTXO set. { locked:false } = nothing confirmed yet, keep waiting. */
  checkCommitmentFunding: (bondId: string) => Promise<{ locked: boolean; txid?: string; lockedSats?: bigint; deposits?: number; chainConfirmed?: boolean }>;
  getCommitmentReclaimQuote: (bondId: string) => Promise<{ finalityDelay: number; minimumDepositSats: number; pegInFeeSats: number; minerFeeSats: bigint; estimatedNetSats: bigint } | null>;
  /** Spend a mature bond directly into a fresh owner-only CLTV bond. The new
   * record stays pending until the normal on-chain confirmation gate promotes it. */
  renewCommitmentBond: (bondId: string, termBlocks: number) => Promise<{
    bondId: string; txid: string; amountSats: bigint; feeSats: bigint; lockUntil: number; pending: boolean;
  }>;
  /** After the term (tip ≥ lockUntil), sweep EVERY UTXO at the bond address back to
   *  the arbiter's own key and broadcast. ⚠ moves the arbiter's OWN sats. Consensus
   *  is the authority: a too-early attempt is rejected by the network and surfaced
   *  calmly. Recovers an already-swept bond (lost state / other device) by adopting
   *  the on-chain spend as the reclaim. */
  reclaimCommitmentBond: (bondId: string, destination?: ReclaimDestinationChoice) => Promise<{
    txid: string;
    alreadyReclaimed?: boolean;
    creditedToChama?: boolean;
    creditOperationId?: string;
    returnAddress?: string;
    destinationAddress?: string;
    reclaimDestination?: CommitmentReclaimDestination;
  }>;
  /** Sweep an already-reclaimed bond's plain on-chain return UTXO into Chama's
   *  Fedimint wallet so it becomes visible in the balance. */
  creditReclaimedCommitmentBond: (bondId: string) => Promise<{
    txid: string;
    operationId?: string;
    amountSats?: bigint;
    alreadyCredited?: boolean;
  }>;
  /** Current chain tip height (for the locked screen's live unlock countdown). */
  getBondChainTip: () => Promise<number>;
  /** Announce a funded+locked bond to a community (kind 38135) so its liveness is
   *  publicly computable + chain-verifiable. The event is signed by the arbiter's
   *  Nostr key; verification recomputes the address + reads it on-chain. */
  publishBondAnnouncement: (bondId: string, community: string, roles?: readonly BondRole[]) => Promise<{ community: string; address: string }>;
  /** Cross-device bond recovery: rebuild local bond records from the user's own
   *  kind-38135 announcements + seed, so a bond posted on one device shows + reclaims
   *  on another with the same npub. Returns how many were newly recovered. */
  recoverMyBonds: (opts?: { allowUserAction?: boolean }) => Promise<BondRecoveryReport>;
  findMyBond: (address: string, lockUntil: number) => Promise<{ bondId: string }>;
  /** Fetch every arbiter's current bond announcement for a community, chain-verified
   *  (the data source for the live-chama liveness score). */
  fetchCommunityBonds: (
    community: string,
    opts?: { allowCachedFallback?: boolean },
  ) => Promise<VerifiedBond[]>;
  /** Arbiters currently excluded by a verified dual-signed fault attestation.
   *  Preference-only and fail-open — see the implementation. */
  fetchFaultExcludedArbiters: (candidates: readonly string[]) => Promise<string[]>;
  /** #77: the signed-in npub's OWN chain-verified bond announcements (kind 38135,
   *  authored by this pubkey, across every community). Lets the Dashboard show a
   *  bond cross-device (a fresh install has no local commitment record). Fail-soft:
   *  a relay/esplora hiccup returns [] rather than throwing into render. */
  fetchMyBonds: () => Promise<VerifiedBond[]>;
  /** Compute a community's live-chama liveness score: chain-verified bonds +
   *  arbiter ratings → coverage/commitment/reputation composite. Pure roll-up over
   *  fetchCommunityBonds; never a hardcoded "Kenya is green". */
  getChamaLiveness: (community: string, signal?: AbortSignal) => Promise<ChamaLiveness>;
  /** The country-LIST companion to getChamaLiveness: ONE batched kind-38135 read
   *  (no `#d`) → per-community count of chain-verified FUNDED+ACTIVE bonded
   *  arbiters (slug → count; zero-count communities omitted). ADDITIVE over the
   *  registry tiers — it can only light rows up, never darken them. Cheap by
   *  construction: only communities that actually announced cost a chain read. */
  fetchBondedArbiterCounts: () => Promise<Record<string, number>>;
  /** V3 #74 steward review: fetch + verify a community's applications,
   *  newest per applicant, already-rostered keys excluded. */
  fetchArbiterApplications: (
    community: string,
    excludePubkeys?: string[],
  ) => Promise<{ applicant: string; statement: string; createdAt: number }[]>;
  /** Publish a community report ("no Chama here yet — make one") captured
   *  during pre-login onboarding, now that a signer exists. Uses the active
   *  signer (the globe picker had none), so the deferred report can finally
   *  be signed + sent to the global arbiters. */
  publishCommunityReport: (
    input: CommunityRequestInput,
  ) => Promise<CommunityRequestSendResult>;
  /** Ratings (kind:38123): publish a one-tap 👍/👎 about a counterparty of a
   *  settled trade. Additive — old clients never query it. */
  rateCounterparty: (tradeId: string, ratee: string, thumb: RatingThumb) => Promise<void>;
  /** Aggregate VERIFIED ratings about a pubkey ({count, positive, negative}),
   *  each checked against the settled trade THIS client knows. */
  fetchRatingSummary: (ratee: string) => Promise<AggregateRatings>;
  /** The (trade, ratee) the signed-in user has already rated, newest thumb per
   *  slot — drives "already rated" vs an active one-tap on the capture surfaces. */
  fetchMyGivenRatings: () => Promise<Array<{ tradeId: string; ratee: string; thumb: RatingThumb; ratedAt?: number }>>;
  /**
   * Wipe the local Fedimint wallet's IndexedDB and reset in-memory state.
   * Use this to recover from a "No modification allowed" seed-mismatch error
   * or any other stuck-state issue. Destructive to the device-local wallet;
   * a new local wallet is created on the next initFedimint().
   */
  resetLocalWallet: () => Promise<void>;
  /**
   * Switch the Fedimint wallet to a different federation. Atomically:
   *   1. Cleans up the in-memory FedimintClient (terminates worker)
   *   2. Wipes the current OPFS file + rotates to a fresh filename
   *   3. Re-initializes with the new invite code
   *
   * Destructive: any ecash held in the previous federation becomes
   * stranded until you switch back. The v0.1.76 balance guard refuses
   * the switch if the current balance is Lightning-withdrawable unless
   * `{ force: true }` is passed, which the UI must only do after explicit
   * user confirmation. Nostr trade history and the signer are unaffected.
   */
  switchFederation: (inviteCode: string, options?: { force?: boolean; persistCustom?: boolean }) => Promise<void>;
  /** (Re-)start the Browse feed subscription for public listings. */
  watchPublicListings: (since?: number) => void;
  watchBrowseListings: (scope: { community?: string; category?: string }) => () => void;
  /**
   * v0.6.5: subscribe to live updates for a specific escrow. Idempotent —
   * a label-keyed map de-duplicates per escrow id. Used by Browse to
   * re-attach a sub for every visible listing on mount/reload, so JOIN
   * events flow live even when the listing was hydrated in a prior
   * session and the cold-start path skipped the implicit
   * loadEscrow→watchEscrow chain.
   */
  watchEscrow: (escrowId: string) => void;
  /** PR 2: read the user's selected community slug (always returns
   *  a valid slug from the registry — defaults to us-blf / Global USD). */
  getCommunity: () => string;
  /** PR 2: persist the user's community choice. Pass empty string to
   *  clear and revert to default. Does NOT auto re-init the wallet —
   *  call initFedimint() afterward to switch federations immediately. */
  setCommunity: (slug: string) => void;
}

// ── Haptic feedback ───────────────────────────────────────────────────────
//
// Web: navigator.vibrate, which honours pattern arrays natively.
//
// Native (Capacitor/Android): navigator.vibrate is gated behind a FRESH
// WebView user-activation, so the boot "Chama ready" buzz was silently
// dropped — on the no-gesture auto-login path it can never fire, and on
// tap-to-connect the relay handshake routinely outlives the ~5s sticky
// activation window (the v2.1 "lost my vibration" regression). The
// native Haptics plugin calls the system vibrator straight through the
// Capacitor bridge with no activation requirement, so on-device we route
// there and FAITHFULLY REPLAY the same pattern every existing call site
// passes — one native pulse per "on" segment — so [50,30,50] et al. feel
// identical to the web version, and no call site changes.

function vibrate(pattern: number | number[] = 50) {
  if (typeof Capacitor !== "undefined" && Capacitor.isNativePlatform()) {
    nativeHapticPattern(pattern);
    return;
  }
  if (typeof navigator !== "undefined" && navigator.vibrate) {
    try {
      navigator.vibrate(pattern);
    } catch {}
  }
}

/** Replay a web-style vibration pattern through the native Haptics
 *  plugin. Web patterns are [on, off, on, off, …] ms; we schedule a
 *  native vibrate for each ON (even-index) segment at its cumulative
 *  time offset so the felt rhythm matches the browser exactly. The
 *  plugin is lazy-imported so it never loads on web or under the
 *  Node/esbuild test runtime (isNativePlatform() is false there, so the
 *  import is never reached). */
function nativeHapticPattern(pattern: number | number[]) {
  const segments = typeof pattern === "number" ? [pattern] : pattern;
  void import("@capacitor/haptics")
    .then(({ Haptics }) => {
      let offset = 0;
      for (let i = 0; i < segments.length; i++) {
        const ms = Math.max(0, Math.floor(segments[i] ?? 0));
        if (i % 2 === 0 && ms > 0) {
          const at = offset;
          setTimeout(() => {
            Haptics.vibrate({ duration: ms }).catch(() => {});
          }, at);
        }
        offset += ms;
      }
    })
    .catch(() => {});
}

// ══════════════════════════════════════════════════════════════════════════
// HOOK
// ══════════════════════════════════════════════════════════════════════════

/**
 * Config accepted by useEscrow. Extends EscrowClientConfig (relays, fees, etc.)
 * with UI-facing callbacks that let the hook communicate multi-phase events
 * back to the UI without the UI having to drive complex promise chains.
 */
export interface UseEscrowConfig extends Partial<EscrowClientConfig> {
  /** Called at each phase of a claim operation — see ClaimPhase. */
  onClaimProgress?: (phase: ClaimPhase) => void;
}

export function useEscrow(config?: UseEscrowConfig): [UseEscrowState, UseEscrowActions] {
  const clientRef = useRef<EscrowClient | null>(null);
  // Synchronous connection gate. React state (`loading`) does not update until
  // the next render, so concurrent auto-login/tap callers could previously all
  // pass the UI guard, create independent EscrowClients, and leak every client
  // except the last one assigned to clientRef. Each leak kept six relay sockets
  // and a public-listings subscription alive. This ref closes that race for
  // every caller, including callers outside App's auto-login effect.
  const connectInFlightRef = useRef(false);
  // Coalesce boot discovery triggers. Relay growth and connect's post-saved-ID
  // heal can overlap; sharing one in-flight run avoids duplicate REQs and
  // loadEscrow work while still allowing a later settled-relay re-heal.
  const discoveryInFlightRef = useRef<Promise<number> | null>(null);
  const publicListingsSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const balanceIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const expiryIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const sentinelIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const clearSessionIntervals = useCallback(() => {
    if (balanceIntervalRef.current) {
      clearInterval(balanceIntervalRef.current);
      balanceIntervalRef.current = null;
    }
    if (expiryIntervalRef.current) {
      clearInterval(expiryIntervalRef.current);
      expiryIntervalRef.current = null;
    }
    if (sentinelIntervalRef.current) {
      clearInterval(sentinelIntervalRef.current);
      sentinelIntervalRef.current = null;
    }
  }, []);
  const publicListingHydrationsPendingRef = useRef(0);
  const fedimintRef = useRef<FedimintClient | null>(null);
  const bridgeRef = useRef<EscrowFedimintBridge | null>(null);
  const signerRef = useRef<Signer | null>(null);
  // Forgotten-trade denylist, in memory. Loaded at connect from the persistent
  // store with the RELIABLE pubkey (the local `pubkey` var) so updateEscrow can
  // honor it the instant Browse events arrive — before `state.pubkey` has even
  // re-rendered. Kept in sync by forgetEscrow / loadEscrow.
  const forgottenIdsRef = useRef<Set<string>>(new Set());
  const hiddenExpiredIdsRef = useRef<Set<string>>(new Set());
  // Liquidity/attention notifications: the second this signed-in session went
  // live. Buyer-interest + new-listing buzzes use it as their backlog guard (the
  // analogue of the transition core's prev-must-be-non-null rule) so a cold-boot
  // replay of old listings/holds never storms. Set at connect; read in
  // updateEscrow, which is a []-dep callback with no access to the closure.
  const notifyLiveSinceRef = useRef<number>(Number.POSITIVE_INFINITY);
  // PR 5: federation health cache. Mirrored into React state for the UI;
  // the ref is the source of truth read inside createFundingInvoice so
  // we don't depend on the latest closure of `state`.
  const balanceLockBusy = useRef(false);
  const healthRef = useRef<{ ok: boolean | null; at: number | null }>({ ok: null, at: null });
  // PR 5: latest state mirror. Lets callbacks read current values
  // (e.g. federationName for error copy) without re-creating the
  // callback on every state change.
  const stateRef = useRef<UseEscrowState | null>(null);
  // v0.6.5: synchronous mirrors of the in-progress flags. setState
  // updates are async — without these refs, two near-simultaneous Fund
  // taps could both pass the gate before React's next render. The ref
  // is the authoritative read at entry; the setState call drives the UI.
  //
  // v0.6.5 follow-up: fundingInProgressRef holds the AbortSignal of
  // the live run (or null when idle), not just a boolean. React
  // StrictMode double-mounts effects in dev: first mount starts run#1
  // and aborts it, then second mount synchronously starts run#2.
  // Between those two, run#1's finally hasn't fired (the awaited
  // promise sits in the microtask queue past the abort), so a
  // boolean ref still reads "in progress" and the second mount
  // gets a false-positive lock-failed. By checking signal.aborted
  // on the held ref, we can let run#2 proceed when run#1 is already
  // dead, while still blocking a real concurrent user Fund tap.
  const fundingInProgressRef = useRef<AbortSignal | null>(null);
  // H4: the browser storage scope the open wallet client was built on, so a
  // wallet is only ever parked or wiped under the file it really is.
  const openScopeRef = useRef<string | null>(null);
  const claimPayoutInProgressRef = useRef(false);
  // High-water mark of the connected-relay count at the last discovery re-fire
  // (see the relay-growth effect). Reset on disconnect so a reconnect within
  // the same hook instance re-discovers from scratch.
  const lastDiscoveryRelayCountRef = useRef(0);

  const [state, setState] = useState<UseEscrowState>({
    connected: false,
    pubkey: null,
    escrows: new Map(),
    onchainObservations: new Map(),
    reloadingEscrows: new Set(),
    relayStatuses: new Map(),
    connectedRelays: 0,
    error: null,
    loading: false,
    publicListingsLoading: false,
    myTradesLoading: false,
    earningsRevision: 0,
    fundingInProgress: false,
    claimPayoutInProgress: false,
    fedimint: {
      initialized: false,
      joined: false,
      federationId: null,
      federationName: hasCustomFederation() ? "External route" : BP_FEDERATION_NAME,
      isCustom: hasCustomFederation(),
      balanceMsats: 0,
      busy: false,
      error: null,
      lastHealthOk: null,
      lastHealthAt: null,
      // v0.3.1 Phase 3: cold-boot probe state. Starts "pending" until
      // initFedimint runs probe1 sequentially after a successful init.
      bootProbeState: "pending",
    },
  });

  const updateFedimint = useCallback((partial: Partial<FedimintState>) => {
    setState(prev => ({ ...prev, fedimint: { ...prev.fedimint, ...withBalanceReadState(partial) } }));
  }, []);

  // PR 5: keep stateRef in sync with state on every render so callbacks
  // can read the latest values without taking `state` as a dependency.
  stateRef.current = state;

  // Mechanical circle returns run while online, including after reconnect.
  // Permission-bound signers never get a background approval prompt.
  useEffect(() => {
    if (!state.pubkey || state.connectedRelays === 0) return;
    const tick = () => {
      const client = clientRef.current;
      if (!client || client.getSigner().requiresUserAction) return;
      void client.maybeAutoRefundChama().catch(error => console.debug("[chama] Circle return refresh:", errorText(error, "")));
    };
    tick();
    const timer = setInterval(tick, 15_000);
    return () => clearInterval(timer);
  }, [state.pubkey, state.connectedRelays]);

  // ── State updater helpers ───────────────────────────────────────────────

  const rejectedRecoveryInFlight = useRef(new Set<string>());
  const updateEscrow = useCallback((escrowId: string, escrowState: EscrowState) => {
    // A pending signed vote is presentation only: do not journal it as history,
    // run recovery, or trigger any committed-state side effects.
    if (escrowState.pendingVote) {
      setState(prev => { const escrows = new Map(prev.escrows); escrows.set(escrowId, escrowState); return { ...prev, escrows }; });
      return;
    }
    // A locally-forgotten ghost stays gone: don't let the Browse/public-
    // listings feed (or any re-delivery) re-add it after a restart. The ref is
    // loaded at connect with the reliable pubkey, so this works even before
    // state.pubkey re-renders. Loading it by ID un-forgets it (see loadEscrow).
    if (forgottenIdsRef.current.has(escrowId)) return;
    escrowState.rejectedLockRecovery = rejectedLockRecovery(escrowState,
      getPendingNativeLock(escrowId), stateRef.current?.pubkey);
    if (escrowState.rejectedLockRecovery && bridgeRef.current && !rejectedRecoveryInFlight.current.has(escrowId)) {
      rejectedRecoveryInFlight.current.add(escrowId);
      void bridgeRef.current.settlePendingNativeLock(escrowId, {ignoreAttemptCap: false}).then(() => {
        setState(prev => {
          const current = prev.escrows.get(escrowId);
          if (!current) return prev;
          const escrows = new Map(prev.escrows);
          escrows.set(escrowId, {...current, rejectedLockRecovery: rejectedLockRecovery(current, getPendingNativeLock(escrowId), prev.pubkey)});
          return {...prev, escrows};
        });
        void refreshBalanceRef.current?.();
      }).catch(error => console.warn("Automatic refused-lock recovery kept the saved note", error))
        .finally(() => rejectedRecoveryInFlight.current.delete(escrowId));
    }
    // Durable trade-history index: remember every trade the user is a party to
    // from this central chokepoint, so My Trades survives relay eviction / a
    // chain that can't rehydrate (loss-proof history). No-op for non-parties;
    // never blocks the state update. Recorded BEFORE the expired-unfunded hide
    // so an expired listing still shows in history (it's the user's own).
    try { recordTradeToIndex(escrowState, stateRef.current?.pubkey ?? null); } catch {}
    if (isExpiredUnfundedEscrow(escrowState, stateRef.current?.pubkey)) {
      setState(prev => {
        if (!prev.escrows.has(escrowId)) return prev;
        const next = new Map(prev.escrows);
        next.delete(escrowId);
        return { ...prev, escrows: next };
      });
      const notifyPubkey = stateRef.current?.pubkey;
      if (notifyPubkey) rememberExpiredUnfundedId(escrowId, notifyPubkey);
      if (!hiddenExpiredIdsRef.current.has(escrowId)) {
        hiddenExpiredIdsRef.current.add(escrowId);
        console.info(`[chama] Hid expired unfunded escrow ${escrowId} from local state`);
      }
      return;
    }

    // #88: buzz the user on a meaningful state transition. stateRef mirrors the
    // committed `state`, so at call time it holds the PRIOR state of this escrow
    // — exactly the prev→next we compare. Fire-and-forget: maybeNotifyTransition
    // is deduped, enable-gated, and permission-gated internally, so it never
    // double-fires (even under StrictMode re-invokes) or blocks the update.
    const priorEscrow = stateRef.current?.escrows.get(escrowId);
    const notifyPubkey = stateRef.current?.pubkey;
    // A circle seat locking is the host's cue (they lock LAST to seal the
    // round), so that one transition carries circle context. Built only for a
    // freshly-locked share — and over a view that already includes it, or the
    // seat count would be one short.
    const isFreshShareLock =
      (escrowState.chamaPolicy === "share-v1" || escrowState.chamaPolicy === "share-v2")
      && escrowState.status === EscrowStatus.LOCKED;
    const circleLockCtx = isFreshShareLock
      ? circleLockContextFor(
          escrowState,
          [
            ...[...(stateRef.current?.escrows.values() ?? [])].filter(e => e.id !== escrowId),
            escrowState,
          ],
          notifyPubkey,
        )
      : null;
    const notificationAllowed = notificationWindowAllows({
      connectedAt: notifyLiveSinceRef.current, now: Math.floor(Date.now() / 1000),
      signedAt: latestNotificationActivityAt(escrowState), state: escrowState, viewer: notifyPubkey,
    });
    if (!notificationAllowed) debugQuietNotification(escrowId);
    if (notificationAllowed) {
      maybeNotifyTransition(priorEscrow, escrowState, notifyPubkey, notifyLiveSinceRef.current, circleLockCtx);

      // Liquidity/attention (Part ①.3 + Part ②): pull the seller back the moment a
      // buyer shows interest (a pre-lock child order / a JOIN hold on their
      // listing), and buzz opted-in users on a fresh home-chama listing. Both are
      // enable-gated, opt-in-gated, backlog-guarded (notifyLiveSinceRef), and
      // deduped internally, so they never block the update or double-fire.
      maybeNotifyBuyerInterest(priorEscrow, escrowState, notifyPubkey, notifyLiveSinceRef.current);
      maybeNotifyNewListing(priorEscrow, escrowState, notifyPubkey, notifyLiveSinceRef.current);
      maybeNotifySavedIntentMatch(priorEscrow, escrowState, notifyPubkey, notifyLiveSinceRef.current);
    }


    // #79: Nostr-native "email alert" — when THIS client caused a trade-critical
    // transition, DM the counterparty so their external Nostr client (Damus/
    // Amethyst) surfaces it. The decider's single-sender rule + the persisted
    // per-(trade,transition) dedup keep it to exactly one send network-wide.
    // Sim is always synthetic. TESTNET field runs — on-chain AND ecash alike —
    // use real Nostr identities and need the same responder alerts as mainnet;
    // suppressing them is exactly how the assigned arbiter (on-chain) and the
    // seller/buyer/arbiter on an ecash order stayed invisible in testing. Only
    // sim mode is muted here.
    if (!isSimModeOn()) {
      const dmClient = clientRef.current;
      if (dmClient) {
        void maybeSendTradeDms(
          priorEscrow,
          escrowState,
          notifyPubkey,
          (pk, msg) => dmClient.sendTradeAlertDM(pk, msg),
        );
      }
    }

    setState(prev => {
      const next = new Map(prev.escrows);
      next.set(escrowId, escrowState);
      return { ...prev, escrows: next };
    });
  }, []);

  const updateRelayStatus = useCallback((relayUrl: string, status: string) => {
    setState(prev => {
      const next = new Map(prev.relayStatuses);
      next.set(relayUrl, status);
      const connected = [...next.values()].filter(s => s === "connected").length;
      return { ...prev, relayStatuses: next, connectedRelays: connected };
    });
  }, []);

  const runDiscovery = useCallback((client: EscrowClient, pubkey: string): Promise<number> => {
    const existing = discoveryInFlightRef.current;
    if (existing) return existing;
    const run = discoverAndLoadMyTrades(client, pubkey, forgottenIdsRef.current);
    discoveryInFlightRef.current = run;
    void run.finally(() => {
      if (discoveryInFlightRef.current === run) discoveryInFlightRef.current = null;
    });
    return run;
  }, []);

  // ── Connect ─────────────────────────────────────────────────────────────

  const connect = useCallback(async () => {
    if (connectInFlightRef.current || clientRef.current) return;
    connectInFlightRef.current = true;
    setState(prev => ({ ...prev, loading: true, error: null }));
    // Keep the construction-local handle reachable from catch: client.connect()
    // or the first subscription can throw before/after clientRef is assigned.
    // Either way, a failed attempt must not leave the retry guard wedged.
    let client: EscrowClient | null = null;

    try {
      // Detect signer (NIP-07 extension or Fedi runtime)
      let signer: Signer;
      try {
        // Check for pre-connected NIP-46 signer (set by App component)
        if ((window as any).__chama_nip46_signer) {
          signer = (window as any).__chama_nip46_signer;
          delete (window as any).__chama_nip46_signer;
        }
        // Check for nsec login
        else if ((window as any).__chama_connect_nsec) {
          const nsec = (window as any).__chama_connect_nsec;
          delete (window as any).__chama_connect_nsec;
          const { NsecSigner } = await import("../escrow-engine/nsec-signer.js");
          signer = new NsecSigner(nsec);
        }
        // Default: NIP-07 extension
        else {
          signer = detectSigner();
        }
      } catch {
        // Fallback: try NIP-07 with a delay (extensions sometimes load late)
        await new Promise(r => setTimeout(r, 500));
        try {
          signer = detectSigner();
        } catch (e) {
          throw new Error("No Nostr signer found. Use the Signer QR option, paste an nsec, or install a NIP-07 extension.");
        }
      }

      const pubkey = await signer.getPublicKey();
      signerRef.current = signer;
      // Stable identity. A fresh signer is built on every connect(), and on the
      // NIP-07/Fedi path the npub comes straight from window.nostr with no
      // app-side persistence (only nsec sign-ins are kept by the shell). The
      // signer already rejects garbage reads (normalizeSignerPubkey); this pins
      // the last-seen identity so a *valid but different* npub is treated as a
      // deliberate, CLEAN re-scope rather than a silent blend of two identities'
      // trades — the "role pill flips between sign-ins" symptom.
      const { changed: identityChanged, previous: previousIdentity } = reconcileIdentity(pubkey);
      if (identityChanged) {
        console.warn(
          `[chama] active identity changed ${previousIdentity?.slice(0, 8)}… → ${pubkey.slice(0, 8)}… — ` +
            `re-scoping cleanly. Fedi/browser identity is provided by window.nostr, not app-side ` +
            `persistence; if this was unexpected, the Fedi runtime isn't deterministically restoring ` +
            `one stored key (the upstream cause).`,
        );
      }
      setLocalStorageUserScope(pubkey);
      // M9: read this user's saved NWC list kept sealed, merge any plain
      // list into it and keep it sealed only; clear the old encrypted copy.
      if (sealedStoreAvailable()) {
        void hydrateSavedNwcConnections({ get: sealedGet, set: sealedSet, delete: sealedDelete, archive: sealedArchive })
          .catch((e) => console.warn("[chama] saved wallets: encrypted store not read; plain list kept", e));
      }
      // v4.3 auth-first RETIRED the v3.5.1 pre-signer pick stash: the globe
      // picker now runs POST-connect and writes the npub scope directly
      // (handleSelectCommunity), so there is nothing to defer-commit here.
      // Drop any stale pre-4.3 stash so an old un-applied pick can never
      // silently claim a future npub on shared storage.
      try { localStorage.removeItem("chama_pending_community"); } catch { /* no-op */ }
      // v3.5.1 #6: refresh the unscoped pre-signin "last home" hint from THIS
      // npub's now-resolvable scoped home, so a web reload (no auto-login)
      // keeps the user past the first-run globe. Covers users whose home was
      // set before the hint existed. Skipped when the npub has no pick yet
      // (fresh npub ⇒ globe is correct).
      {
        const resolvedHome = getUserCommunitySlugRaw();
        if (resolvedHome) setLastHomeHint(resolvedHome);
      }
      // Hydrate the forgotten-trade denylist NOW, with the reliable pubkey, so
      // the Browse feed (which starts below, before state.pubkey re-renders)
      // can't re-add a ghost the user forgot on a prior run.
      forgottenIdsRef.current = new Set(getForgottenEscrowIds(pubkey));

      // When this signed-in session went live. Inbound chat older than this is
      // backlog (cold-boot / heal replay) and must stay silent; only messages
      // arriving live buzz — the analogue of the transition core's prev-must-be-
      // non-null guard, for a stream that has no "prev".
      const chatNotifyLiveSince = Math.floor(Date.now() / 1000);
      // Same live-since powers the buyer-interest + new-listing backlog guards,
      // read from updateEscrow (a []-dep callback outside this closure).
      notifyLiveSinceRef.current = chatNotifyLiveSince;

      const callbacks: EscrowClientCallbacks = {
        onStateUpdate: (id, s) => updateEscrow(id, s),
        onHistoryReload: (id, loading) => setState(prev => {
          const reloadingEscrows = new Set(prev.reloadingEscrows);
          if (loading) reloadingEscrows.add(id); else reloadingEscrows.delete(id);
          return { ...prev, reloadingEscrows };
        }),
        onChatMessage: (id, msg) => {
          const chatClient = clientRef.current;
          if (!chatClient) return;
          // Chat messages are embedded in escrow state via the engine.
          // Force React re-render with the updated chatMessages.
          updateEscrow(id, chatClient.getState(id)!);
          // OS-buzz the inbound message per the DM preference (auto = arbiters
          // only). The pure decision + delivery live in notify-service.
          const s = chatClient.getState(id);
          if (s && msg.pubkey.toLowerCase() !== pubkey.toLowerCase() && notificationWindowAllows({
            connectedAt: chatNotifyLiveSince, now: Math.floor(Date.now() / 1000),
            signedAt: msg.timestamp, state: s, viewer: pubkey,
          })) {
            vibrate([20, 30, 20]);
            maybeNotifyChatMessage(s, msg, pubkey, chatNotifyLiveSince);
          } else debugQuietNotification(id);
        },
        onValidationError: (id, error, eventId) => {
          console.debug(`[escrow] Validation error on ${id}: ${error} (event: ${eventId})`);
        },
        onRelayStatus: (url, status) => updateRelayStatus(url, status),
        onPublicListingHydration: (pending) => {
          publicListingHydrationsPendingRef.current = pending;
          if (pending > 0) {
            setState(prev => ({ ...prev, publicListingsLoading: true }));
            return;
          }
          if (publicListingsSettleTimerRef.current) {
            clearTimeout(publicListingsSettleTimerRef.current);
            publicListingsSettleTimerRef.current = null;
          }
          setState(prev => ({ ...prev, publicListingsLoading: false }));
        },
        onPublicListingsSettled: () => {
          // EOSE quorum means the initial public query has a complete-enough
          // relay reading. Give already-delivered CREATE handlers one brief
          // turn to register their full-chain hydration, then settle an empty
          // feed immediately instead of waiting out the 10s safety fallback.
          if (publicListingsSettleTimerRef.current) {
            clearTimeout(publicListingsSettleTimerRef.current);
          }
          publicListingsSettleTimerRef.current = setTimeout(() => {
            publicListingsSettleTimerRef.current = null;
            if (publicListingHydrationsPendingRef.current === 0) {
              setState(prev => ({ ...prev, publicListingsLoading: false }));
            }
          }, 250);
        },
        onMoneyPublishAcknowledged: (entry) => {
          if (entry.type === "premium" && entry.amountMsats) {
            recordPremiumPaid(entry.escrowId, entry.amountMsats, entry.operationId);
          } else if (entry.type === "lock") {
            void bridgeRef.current?.settlePendingNativeLock(entry.escrowId, { ignoreAttemptCap: true });
          }
        },
      };

      client = new EscrowClient(signer, {
        relays: config?.relays || DEFAULT_RELAYS,
        defaultPlatformFeeBps: config?.defaultPlatformFeeBps ?? 50,
        platformFeePubkey: config?.platformFeePubkey,
        defaultExpirySeconds: config?.defaultExpirySeconds ?? 86_400,
        ...config,
        // A6 background push (opt-in): wake a sleeping counterparty on each
        // chain publish. Self-gates — a no-op until the user enables it.
        chainEventTagger: makeChainEventTagger(signer),
      }, callbacks);

      client.connect();
      clientRef.current = client;
      if ((import.meta as any).env?.VITE_CHAMA_PROFILE_RELAY) {
        (globalThis as any).__CHAMA_PROFILE_CLIENT__ = client;
      }

      // Start Browse feed — subscribe to public CREATE events from the last 7 days.
      // These flow through the same onStateUpdate callback and land in `escrows`;
      // the UI filters by "am I a participant" to split Browse from My trades.
      client.watchPublicListings();

      // Identity-wide accounting: recover self-encrypted premium receipts from
      // relays, then backfill receipts for legacy local-only redemptions. This
      // is history synchronization only; bearer ecash stays device-local.
      void syncArbiterEarnings(client)
        .then(() => setState(prev => ({ ...prev, earningsRevision: prev.earningsRevision + 1 })))
        .catch(() => { /* fail-soft; the next boot/reconnect retries */ });

      // A public CREATE is intentionally hidden until its complete chain has
      // been quorum-verified (otherwise a stale completed offer can flash as
      // OPEN). During that bounded verification window, tell Browse the truth
      // instead of briefly claiming there are no offers. An actually-empty
      // community settles after the same cold-start budget.
      if (publicListingsSettleTimerRef.current) clearTimeout(publicListingsSettleTimerRef.current);
      publicListingsSettleTimerRef.current = setTimeout(() => {
        publicListingsSettleTimerRef.current = null;
        // No CREATE arrived: the initial public query is genuinely empty. If a
        // chain is still in flight, its completion callback owns settlement.
        if (publicListingHydrationsPendingRef.current === 0) {
          setState(prev => ({ ...prev, publicListingsLoading: false }));
        }
      }, 10_000);

      setState(prev => ({
        ...prev,
        connected: true,
        signerNeedsUserAction: signer.requiresUserAction === true,
        pubkey,
        loading: false,
        publicListingsLoading: true,
        myTradesLoading: true,
        // Clean re-scope on a changed identity: drop the prior npub's escrows
        // so the role/pill can never be computed against the wrong identity.
        // The saved-ID reload + active discovery below repopulate for the new
        // npub. (Same-identity reconnects keep their in-memory map.)
        ...(identityChanged ? { escrows: new Map() } : {}),
      }));

      // Connecting/hydrating is not a trade event: quiet sign-in stays quiet.

      clearSessionIntervals();

      // Start periodic balance refresh — every 30 seconds
      balanceIntervalRef.current = setInterval(() => {
        if (!mountedRef.current) return;
        refreshBalanceRef.current?.().catch(() => {});
      }, 30_000);

      // Start periodic expiry checker — every 60 seconds, check all loaded escrows
      // v0.1.65: periodic heal — also scan EXPIRED so stuck chains get
      // healed by any online participant, not just those who happened
      // to open the specific trade. The client-side guard inside
      // maybeAutoRefundExpired filters by role + vote-state, so this
      // is safe to call broadly.
      expiryIntervalRef.current = setInterval(async () => {
        if (!mountedRef.current || !clientRef.current) return;
        const escrowClient = clientRef.current;
        const now = Math.floor(Date.now() / 1000);
        void escrowClient.maybeAutoRefundChama(now).catch(() => {});
        // Durable-claim heartbeat: no-op when nothing is pending; otherwise
        // keeps re-offering un-acked CLAIMs until the preferred relay takes
        // them (v6.4 runway item 1 — the zombie-claim factory).
        void escrowClient.drainDurableClaims().catch(() => {});
        void escrowClient.drainDurableMoneyPublishes(now).catch(() => {});
        for (const [escrowId, escrowState] of (escrowClient as any).states || []) {
          const isStuckLocked =
            escrowState.status === "LOCKED" && now > escrowState.expiresAt;
          const isStuckExpired =
            escrowState.status === "EXPIRED" &&
            !escrowState.eventChain?.some?.((e: any) => e.kind === 38104);
          if (isStuckLocked || isStuckExpired) {
            try {
              await (escrowClient as any).maybeAutoRefundExpired?.(escrowId);
            } catch {}
            // Belt-and-suspenders for the resolve-starvation gap: if the
            // healing votes already meet 2-of-3 but the RESOLVE never landed,
            // publish it from here too (its guards no-op safely otherwise).
            try {
              await (escrowClient as any).maybeAutoResolve?.(escrowId);
            } catch {}
          }
        }
      }, 60_000);

      // ── v0.1.67: Mechanism B sentinel ─────────────────────────────
      //
      // Background heal for stuck trades the user is a participant in.
      // Two heals: stuck-LOCKED-past-expiry (publish my REFUND vote)
      // and stuck-FUNDED-past-expiry as initiator (publish CANCEL).
      // COMPLETE is deliberately not auto-healed here: it is a money
      // statement and must wait for the claim balance to actually land.
      //
      // In-memory dedup prevents retrying the same heal every tick.
      // Accepts duplicates across clients (state machine dedupes at
      // replay via ALREADY_VOTED / TERMINAL_STATE / INVALID_STATE).
      //
      // Scope: escrowClient.states where the user's pubkey appears in
      // state.participants. Ground-truth filter — independent of
      // savedIds localStorage state.
      const sentinelDedup = new Map<string, Set<string>>();
      const markAttempted = (escrowId: string, healKind: string) => {
        const set = sentinelDedup.get(escrowId) ?? new Set<string>();
        set.add(healKind);
        sentinelDedup.set(escrowId, set);
      };
      const alreadyAttempted = (escrowId: string, healKind: string): boolean =>
        sentinelDedup.get(escrowId)?.has(healKind) ?? false;

      sentinelIntervalRef.current = setInterval(async () => {
        if (!mountedRef.current) return;
        if (!clientRef.current || !signerRef.current) return;
        const escrowClient = clientRef.current;
        let myPubkey: string;
        try {
          myPubkey = await signerRef.current.getPublicKey();
        } catch {
          // Signer not ready — skip this tick silently.
          return;
        }

        const nowSec = Math.floor(Date.now() / 1000);
        let scanned = 0;
        let heals = 0;

        for (const [escrowId, escrowState] of (escrowClient as any).states || []) {
          scanned++;

          // Determine my role in this trade, if any. If I'm not a
          // participant, skip entirely — this is the scope guard.
          const p = escrowState.participants;
          let myRole: Role | null = null;
          if (p.buyer === myPubkey) myRole = Role.BUYER;
          else if (p.seller === myPubkey) myRole = Role.SELLER;
          else if (p.arbiter === myPubkey) myRole = Role.ARBITER;
          if (!myRole) continue;

          // ── Heal #1: LOCKED past expiry, I haven't voted REFUND ──
          if (
            escrowState.status === "LOCKED" &&
            nowSec > escrowState.expiresAt &&
            escrowState.votes?.[myRole] === undefined &&
            !alreadyAttempted(escrowId, "refund-vote")
          ) {
            markAttempted(escrowId, "refund-vote");
            try {
              await escrowClient.vote(escrowId, Outcome.REFUND);
              heals++;
              console.log(`[chama] sentinel: published REFUND vote on ${escrowId}`);
            } catch (e) {
              console.debug(`[chama] sentinel: REFUND vote on ${escrowId} suppressed:`, (e as Error)?.message);
            }
            continue;
          }

          // ── Heal #2: CREATED past expiry, no LOCK, I'm the initiator ──
          // Atomic-funding model: trades sit in CREATED until LOCK fires.
          // If a buyer never paid by the deadline, the initiator cancels.
          const isInitiator = escrowState.initiator?.pubkey === myPubkey;
          if (
            escrowState.status === "CREATED" &&
            nowSec > escrowState.expiresAt &&
            isInitiator &&
            !escrowState.rejectedLocks?.some((row: NonNullable<EscrowState["rejectedLocks"]>[number]) => row.event.pubkey === myPubkey) &&
            !alreadyAttempted(escrowId, "cancel")
          ) {
            markAttempted(escrowId, "cancel");
            try {
              await escrowClient.cancel(escrowId, "never_locked_past_expiry");
              heals++;
              console.log(`[chama] sentinel: published CANCEL on ${escrowId} (stuck CREATED past expiry)`);
            } catch (e) {
              console.debug(`[chama] sentinel: CANCEL on ${escrowId} suppressed:`, (e as Error)?.message);
            }
          }
        }

        console.log(`[chama] sentinel: scanned ${scanned} escrows, ${heals} heals`);
      }, 5 * 60_000);

      // Auto-reload saved escrows — wait for relays to connect first
      const savedIds = getSavedEscrowIds(pubkey);
      if (savedIds.length > 0) {
        const connectedClient = client!;
        // Wait for at least 2 relays to connect (up to 5 seconds)
        let waited = 0;
        while (waited < 5000) {
          if (!mountedRef.current || clientRef.current !== connectedClient) return;
          const connectedCount = [...(client as any).relayManager.relays.values()]
            .filter((r: any) => r.status === "connected").length;
          if (connectedCount >= 2) break;
          await new Promise(r => setTimeout(r, 500));
          waited += 500;
        }
        if (!mountedRef.current || clientRef.current !== connectedClient) return;
        const finalConnected = [...(client as any).relayManager.relays.values()]
          .filter((r: any) => r.status === "connected").length;
        console.log(`[chama] Reloading ${savedIds.length} saved escrow(s) with ${finalConnected} relays connected...`);
        // v0.1.66.32: cap raised 10 → 50 to match save cap.
        // Users with >10 saved trades were silently having older
        // escrows skipped on cold start, causing stale-forever state.
        const prioritizedSavedIds = [...savedIds];
        prioritizeHomeCommunity(prioritizedSavedIds, connectedClient);
        // Replay the durable pointers with the same small, field-proven pool
        // used by active discovery. The old serial loop made a 50-trade
        // account wait on 50 independent relay round trips before discovery
        // could even begin, which is why Me sometimes appeared ten-plus
        // seconds after the rest of the shell. Three in flight stays below
        // the WebView subscription ceiling while making boot time bounded by
        // relay batches rather than total history length.
        await mapPool(prioritizedSavedIds.slice(0, MAX_SAVED_ESCROW_IDS), HEAL_CONCURRENCY, async (id) => {
          if (!mountedRef.current || clientRef.current !== connectedClient) return;
          try {
            const loaded = await connectedClient.loadEscrow(id);
            if (loaded && isExpiredUnfundedEscrow(loaded, pubkey)) {
              (connectedClient as any).states?.delete?.(id);
              (connectedClient as any).rawEvents?.delete?.(id);
              rememberExpiredUnfundedId(id, pubkey);
            }
          } catch (e) {
            console.debug(`[chama] Could not reload ${id}:`, e);
          }
          // Yield after each completed job so historical replay cannot starve
          // input/rendering even when all three slots finish together.
          await new Promise<void>(resolve => setTimeout(resolve, 0));
        });
      }

      if (!mountedRef.current || clientRef.current !== client) return;

      // ── Active relay discovery (self-healing My Trades) ────────────────
      // Don't let My Trades depend on a wipeable localStorage ID list:
      // rebuild it from relays (events this npub authored ∪ events tagging
      // it). Background/non-blocking — fired after sign-in completes, like
      // openEscrow's refetch — so it never delays connect. Union-only and
      // denylist-aware (see discoverAndLoadMyTrades). Runs on every client;
      // a fresh APK install or any wiped cache benefits identically.
      void runDiscovery(client, pubkey).finally(() => {
        if (!mountedRef.current || clientRef.current !== client) return;
        setState(prev => ({ ...prev, myTradesLoading: false }));
      });
    } catch (e) {
      // A partial client used to survive here. Because connect() guards on a
      // non-null clientRef, every later tap then returned silently until a full
      // page refresh recreated the hook. Tear down both the local and published
      // handles so the very next tap is a real retry.
      clearSessionIntervals();
      if (publicListingsSettleTimerRef.current) {
        clearTimeout(publicListingsSettleTimerRef.current);
        publicListingsSettleTimerRef.current = null;
      }
      const failedClient = clientRef.current ?? client;
      try { failedClient?.disconnect(); } catch { /* best-effort failed-connect cleanup */ }
      clientRef.current = null;
      signerRef.current = null;
      lastDiscoveryRelayCountRef.current = 0;
      discoveryInFlightRef.current = null;
      publicListingHydrationsPendingRef.current = 0;
      setLocalStorageUserScope(null);
      setState(prev => ({
        ...prev,
        connected: false,
        loading: false,
        publicListingsLoading: false,
        myTradesLoading: false,
        error: e instanceof Error ? e.message : String(e),
      }));
    } finally {
      connectInFlightRef.current = false;
    }
  }, [config, updateEscrow, updateRelayStatus, runDiscovery, clearSessionIntervals]);

  // ── Disconnect ──────────────────────────────────────────────────────────

  const disconnect = useCallback(() => {
    clearSessionIntervals();
    if (publicListingsSettleTimerRef.current) {
      clearTimeout(publicListingsSettleTimerRef.current);
      publicListingsSettleTimerRef.current = null;
    }
    clientRef.current?.disconnect();
    clientRef.current = null;
    fedimintRef.current?.cleanup().catch((e) =>
      console.debug("[chama] fedimint cleanup error:", e)
    );
    fedimintRef.current = null;
    openScopeRef.current = null;
    bridgeRef.current = null;
    signerRef.current = null;
    fundingInProgressRef.current = null;
    claimPayoutInProgressRef.current = false;
    lastDiscoveryRelayCountRef.current = 0;
    discoveryInFlightRef.current = null;
    publicListingHydrationsPendingRef.current = 0;
    setLocalStorageUserScope(null);
    clearSeedCache();
    setState({
      connected: false,
      pubkey: null,
      escrows: new Map(),
    onchainObservations: new Map(),
      reloadingEscrows: new Set(),
      relayStatuses: new Map(),
      connectedRelays: 0,
      error: null,
      loading: false,
      publicListingsLoading: false,
      myTradesLoading: false,
      earningsRevision: 0,
      fundingInProgress: false,
      claimPayoutInProgress: false,
      fedimint: {
        initialized: false,
        joined: false,
        federationId: null,
        federationName: hasCustomFederation() ? "External route" : BP_FEDERATION_NAME,
        isCustom: hasCustomFederation(),
        balanceMsats: 0,
        busy: false,
        error: null,
        lastHealthOk: null,
        lastHealthAt: null,
        // v0.3.1 Phase 3: matches the primary initial state above.
        // disconnect() resets to pre-init shape; bootProbeState resets
        // with it.
        bootProbeState: "pending",
      },
    });
  }, [clearSessionIntervals]);

  // ── Cleanup on unmount ──────────────────────────────────────────────────
  //
  // v0.1.66.34: mountedRef is the kill-switch for long-lived async polls
  // (the claim watchdog in particular). setTimeout-driven polls hold
  // closures over fedimintRef/updateFedimint, and firing those after
  // unmount produces React "state update on unmounted component" warnings
  // — worse, calling updateFedimint() on a stale instance can race a
  // freshly-mounted hook's state and clobber a real balance update with
  // a stale read.

	  const mountedRef = useRef(true);

	  useEffect(() => {
	    mountedRef.current = true;
	    return () => {
	      mountedRef.current = false;
	      clearSessionIntervals();
	      if (publicListingsSettleTimerRef.current) {
	        clearTimeout(publicListingsSettleTimerRef.current);
	        publicListingsSettleTimerRef.current = null;
	      }
	      clientRef.current?.disconnect();
	      clientRef.current = null;
	      if ((import.meta as any).env?.DEV && (import.meta as any).hot) {
	        console.debug("[chama] preserving live Fedimint session across Vite hot reload cleanup; relay sockets closed");
	        return;
	      }
	      const fedimint = fedimintRef.current;
	      fedimint?.cleanup().catch(() => {});
	      if (fedimintRef.current === fedimint) {
	        fedimintRef.current = null;
	        openScopeRef.current = null;
	      }
	      if (bridgeRef.current) bridgeRef.current = null;
      setLocalStorageUserScope(null);
    };
  }, []);

  // ── Re-fire discovery as the connected-relay set grows ──────────────────
  // On a slow webview the initial discovery + saved-ID reload at connect can
  // run before all relays are up. Even with the relay-manager's quorum gate,
  // the connect budget can elapse with a partial set. As more relays come
  // online, re-run active discovery (union-only, denylist-aware) so a list
  // built off a partial set heals to the full one. The FIRST growth starts
  // immediately (fetchOnce itself still waits for relay quorum). Later growth
  // retains the debounce so staggered connects coalesce into one settled pass.
  useEffect(() => {
    if (!state.connected || !state.pubkey) return;
    const client = clientRef.current;
    if (!client) return;
    if (state.connectedRelays <= lastDiscoveryRelayCountRef.current) return;
    const pk = state.pubkey;
    const grewTo = state.connectedRelays;
    const delay = lastDiscoveryRelayCountRef.current === 0
      ? INITIAL_DISCOVERY_DELAY_MS
      : RELAY_GROWTH_DEBOUNCE_MS;
    const t = setTimeout(() => {
      lastDiscoveryRelayCountRef.current = grewTo;
      void runDiscovery(client, pk);
      // The connect-time earnings sync can begin before a slow Android WebView
      // has any usable relay socket. Retry as the relay set comes alive so a
      // legacy v5.3 local premium (first opened under v5.4) is actually
      // backfilled instead of waiting for another app restart.
      void syncArbiterEarnings(client)
        .then(() => setState(prev => ({ ...prev, earningsRevision: prev.earningsRevision + 1 })))
        .catch(() => {});
    }, delay);
    return () => clearTimeout(t);
  }, [state.connected, state.pubkey, state.connectedRelays, runDiscovery]);

  // ── Trade actions ───────────────────────────────────────────────────────

  const requireClient = (): EscrowClient => {
    if (!clientRef.current) {
      // Tag the throw so callers can tell a transient handshake window
      // (connect() dispatched, sockets still coming up) apart from a genuine
      // signed-out state, and show "Connecting…/retry" vs a dead-end. The
      // message is unchanged so existing string-based catches still match.
      const err: any = new Error("Not connected — call connect() first");
      err.code = stateRef.current?.loading ? "RELAYS_CONNECTING" : "NOT_CONNECTED";
      throw err;
    }
    return clientRef.current;
  };

  // ── Readiness gates (relay-connect resilience) ──────────────────────────
  // "Ready" = a live client + signer + ≥1 actually-open relay. We read the
  // client's live relayManager (not React state) to avoid the connected-flips-
  // -true-synchronously skew the init path documents.
  const isRelayReady = (): boolean => {
    const client: any = clientRef.current;
    if (!client || !signerRef.current) return false;
    try {
      const connected = [...client.relayManager.relays.values()]
        .filter((r: any) => r.status === "connected").length;
      return connected >= 1;
    } catch {
      return false;
    }
  };

  /**
   * Resolve once the relay layer is usable, or after `waitMs`. Returns true if
   * ready. When not ready and a client exists, fires a one-shot forceReconnectAll
   * to expedite recovery of any backed-off/abandoned relays, then polls. With no
   * client/signer at all (signed out) it returns false immediately — waiting
   * can't help. This is the soft-gate behind Create/Join: never a dead-end throw
   * during the handshake window.
   */
  const ensureRelayReady = async (waitMs = READY_WAIT_MS): Promise<boolean> => {
    if (isRelayReady()) return true;
    if (!clientRef.current || !signerRef.current) return false;
    try { clientRef.current.forceReconnectAll(); } catch {}
    let waited = 0;
    while (waited < waitMs) {
      await new Promise(r => setTimeout(r, READY_POLL_MS));
      waited += READY_POLL_MS;
      if (isRelayReady()) return true;
    }
    return isRelayReady();
  };

  /**
   * Wait (bounded) for the Fedimint wallet to be init+joined. Funding can't run
   * without it; init in turn needs relays, so we nudge the relay layer once.
   * On timeout the caller STILL fails (no deferred payment) — one tap = one
   * intent — but if the wallet finished (re)joining inside the window, the
   * original Fund tap proceeds.
   */
  const ensureFedimintReady = async (waitMs = FUND_READY_WAIT_MS): Promise<boolean> => {
    const ok = () => {
      const f = fedimintRef.current;
      return !!(f && f.isInitialized() && f.isJoined());
    };
    return waitForFundingWallet({
      isReady: ok,
      joinFailure: () => {
        const fed = stateRef.current?.fedimint;
        return fed && !fed.busy && !fed.joined ? fed.error : null;
      },
      nudge: () => clientRef.current?.forceReconnectAll(),
      waitMs,
      pollMs: READY_POLL_MS,
    });
  };

  /**
   * Explicit recovery lever for the in-app "Reconnect" control. Re-probes every
   * backed-off/abandoned relay (the per-relay backoff gives up after
   * MAX_RETRY_COUNT and won't recover on its own), and re-arms My-Trades
   * discovery (whose growth gate latches a high-water mark) so the resulting
   * reconnects reload each trade's chain + chat.
   */
  const recoverRelays = useCallback(() => {
    try { clientRef.current?.forceReconnectAll(); } catch {}
    lastDiscoveryRelayCountRef.current = 0;
  }, []);

  const readSeed = useCallback(async (client: EscrowClient, signer: Signer, requireRestoreConfirmation = false) => {
    // Bitcoin key derivation is safe on multiple devices. Only a mnemonic
    // installed into a Fedimint client needs the nonce-reuse acknowledgement.
    try { return await getOrCreateSeed(client, signer, { requireRestoreConfirmation }); }
    catch (error) {
      if ((error instanceof SeedNeedsRecoveryCode || error instanceof SeedNeedsRestoreConfirmation)
        && signerRef.current === signer && clientRef.current === client) {
        setState(prev => ({ ...prev, seedRecovery: { pubkey: error.pubkey,
          needsCode: error instanceof SeedNeedsRecoveryCode,
          requireRestoreConfirmation: requireRestoreConfirmation ||
            (prev.seedRecovery?.pubkey === error.pubkey && prev.seedRecovery.requireRestoreConfirmation) } }));
      }
      throw error;
    }
  }, []);
  // Recovery-only seed read for bonds (#31): never creates a seed. A protected
  // v2 backup (#38) raises the same recovery-code request as readSeed, so the
  // unlock form appears and the user retries the bond action afterwards.
  const readExistingSeed = useCallback(async (client: EscrowClient, signer: Signer, allowUserAction = false) => {
    try { return await getExistingSeed(client, signer, allowUserAction); }
    catch (error) {
      if ((error instanceof SeedNeedsRecoveryCode || error instanceof SeedNeedsRestoreConfirmation)
        && signerRef.current === signer && clientRef.current === client) {
        setState(prev => ({ ...prev, seedRecovery: { pubkey: error.pubkey,
          needsCode: error instanceof SeedNeedsRecoveryCode,
          requireRestoreConfirmation: prev.seedRecovery?.pubkey === error.pubkey && prev.seedRecovery.requireRestoreConfirmation } }));
      }
      throw error;
    }
  }, []);
  const dismissSeedRecovery = useCallback(() => {
    setState(prev => ({ ...prev, seedRecovery: null }));
  }, []);
  const unlockSeedBackup = useCallback(async (code: string, confirmed: boolean) => {
    const client = clientRef.current, signer = signerRef.current;
    const request = stateRef.current?.seedRecovery;
    if (!client || !signer || !request || (request.requireRestoreConfirmation && !confirmed)) {
      throw new Error('The recovery request is missing or needs confirmation.');
    }
    if (await signer.getPublicKey() !== request.pubkey) throw new Error('Your signed-in identity changed.');
    await getOrCreateSeed(client, signer, { recoveryCode: code, restoreConfirmed: confirmed,
      requireRestoreConfirmation: request.requireRestoreConfirmation });
    if (clientRef.current !== client || signerRef.current !== signer) throw new Error('Your signed-in identity changed.');
    setState(prev => ({ ...prev, seedRecovery: null }));
    // Only unlock the reader. The user retries the original action explicitly;
    // restoring never resumes a failed funding or signing operation on its own.
  }, []);

  const myEscrowKey = useCallback(async (escrowId: string) => {
    const client = requireClient();
    const signer = signerRef.current;
    if (!signer) throw new Error("Not connected");
    const words = await readSeed(client, signer);
    return deriveEscrowSigningKey(
      Array.isArray(words) ? words.join(" ") : String(words),
      escrowId,
      { network: ESCROW_NETWORK },
    );
  }, []);

  /** M10: an on-chain trade key is only as restorable as the seed backup on
   *  relays. Confirm a relay holds it before the key goes into any signed
   *  CREATE or JOIN; nothing is signed and no sats move when it can't be. */
  const requireRestorableEscrowKey = useCallback(async (client: EscrowClient) => {
    const signer = signerRef.current;
    if (!signer) throw new Error("Not connected");
    await readSeed(client, signer);
    const check = await confirmSeedBackupOnRelays(client, signer);
    if (!check.confirmed) throw new SeedBackupUnconfirmed(check.problem);
  }, [readSeed]);

  const createEscrow = useCallback(async (params: Parameters<EscrowClient["createEscrow"]>[0]) => {
    // Soft-gate (relay resilience): if relays are still handshaking, wait briefly
    // and auto-retry instead of dead-ending with "Not connected". Instant when
    // already ready. Create moves no sats, so proceeding once ready is safe.
    if (!(await ensureRelayReady())) {
      const err: any = new Error("Couldn't reach the network — check your connection and try again.");
      err.code = clientRef.current ? "RELAYS_CONNECTING" : "NOT_CONNECTED";
      throw err;
    }
    const client = requireClient();

    // v0.4.4: CREATE no longer probes the federation. Pillar 2.3
    // ("federation follows the listing") only requires the `fed` tag
    // (federation ID), which the running client always knows from
    // init — no roundtrip needed. The legacy fedPrefix tag is no
    // longer emitted (probeResult is always null here), so new CREATE
    // events carry only the fed-ID. Buyers gate JOIN on fed-ID
    // equality (useEscrow.joinEscrow) and the LOCK bridge gates on
    // the same fed-ID, so the prefix path is structurally dead.
    //
    // deriveCreateFedTags handles probeResult: null cleanly: it emits
    // `fed` from cachedFedId alone and omits `fedPrefix`.
    // 6.4.35: with no joined wallet, stamp the federation the listing's own
    // mintUrl names. An unstamped listing is read through its community's
    // ORIGINAL federation by every version (communityWireInvite), so a new
    // us-blf listing without `fed` would point at the closing first BLF.
    const cachedFedId = fedimintRef.current?.getFederationId()
      ?? expectedFederationIdForInvite((params as { mintUrl?: string }).mintUrl)
      ?? null;
    const fedTags = deriveCreateFedTags({ cachedFedId, probeResult: null });
    // 6.4.35: no new listing on a federation that announced its shutdown.
    // Create moves no sats; refusing here keeps a lock from ever being asked
    // for on it. On-chain escrow doesn't use a federation.
    const closing = (params as { escrowMode?: string }).escrowMode === "onchain" || isSimModeOn()
      ? null
      : closingFederation(cachedFedId);
    if (closing) {
      const lang = getCurrentLang();
      const err: any = new Error(translate(lang, federationHasClosed(closing.closesOn) ? "app.federationClosedCreate" : "app.federationClosingCreate", { date: closingDateLabel(closing.closesOn, lang) }));
      err.code = "FEDERATION_CLOSING";
      err.closesOn = closing.closesOn;
      throw err;
    }

    // Sandbox/test lever: override the default trade expiry for CREATEs made
    // on THIS device. Consensus-safe by construction — expirySeconds becomes
    // committed wire data in the CREATE event, so every client derives the
    // same expiry and the same arbiter-substitution floor (min(4h, half the
    // remaining life)) from it. Example: localStorage.setItem(
    // "chama_create_expiry_seconds", "1800") → 30-minute trades whose
    // backup-arbiter floor opens after ~15 minutes. Remove the key for the
    // 24h default. Clamped to [5 minutes, 30 days].
    const expiryOverride = readCreateExpiryOverride();
    assertCreatePaymentMethods(params as Parameters<typeof assertCreatePaymentMethods>[0]);
    if ((params as { escrowMode?: string }).escrowMode === "onchain") await requireRestorableEscrowKey(client);
    const result = await client.createEscrow({
      ...params,
      ...(params.expirySeconds === undefined && expiryOverride !== null
        ? { expirySeconds: expiryOverride }
        : {}),
      fedPrefix: params.escrowMode === "onchain" ? undefined : fedTags.fedPrefix,
      fed: params.escrowMode === "onchain" ? undefined : fedTags.fed,
      // Tier 2.1: derive the creator's escrow key from the REAL escrow id, which
      // only exists inside createEscrow. Per-trade keys, no commingling.
      ...((params as { escrowMode?: string }).escrowMode === "onchain"
        ? {
            escrowKeyFor: async (id: string) => {
              try { return msBytesToHexLocal((await myEscrowKey(id)).xonly); }
              catch { return undefined; }
            },
          }
        : {}),
    });
    saveEscrowId(result.escrowId, stateRef.current?.pubkey ?? null);
    vibrate([40, 20, 40, 20, 80]); // Celebratory haptic
    return result;
  }, [myEscrowKey, requireRestorableEscrowKey]);

  const joinEscrow = useCallback(async (
    escrowId: string,
    role: Role,
    opts: { selectedItems?: SelectedMenuItem[]; amountMsats?: number; orderFinalized?: boolean } = {},
  ) => {
    // Soft-gate (relay resilience): wait briefly for the relay handshake rather
    // than dead-ending. JOIN itself moves no sats (the fund step does), so
    // proceeding once ready on the user's tap is safe.
    if (!(await ensureRelayReady())) {
      const err: any = new Error("Couldn't reach the network — check your connection and try again.");
      err.code = clientRef.current ? "RELAYS_CONNECTING" : "NOT_CONNECTED";
      throw err;
    }
    const client = requireClient();

    // JOIN signs a seat reservation. Federation equality belongs at the
    // actual ecash funding/claim boundary, never at joining or chatting.

    // M10: a JOIN carries the only copy of this party's on-chain key and a
    // seat cannot be re-keyed, so refuse the JOIN itself, before signing,
    // when the seed backup behind that key isn't confirmed on relays.
    const seatState = client.getState(escrowId);
    const mySeat = stateRef.current?.pubkey;
    // Jet (6.4.31): no buyer enters a cash trade that never said how the cash is paid.
    if (!(mySeat && seatState && getEffectiveParticipantAt(seatState, role) === mySeat)) assertJoinPaymentMethods(seatState, role);
    // Re-tapping a seat this account still holds signs no new JOIN. An
    // expired hold leaves the pubkey recorded but the seat empty, and a
    // re-join there re-records the key, so that one is checked.
    if (seatState && (seatState.escrowMode ?? "ecash") === "onchain"
      && !(mySeat && getEffectiveParticipantAt(seatState, role) === mySeat)) {
      await requireRestorableEscrowKey(client);
    }

    try {
      // Tier 2.1: an on-chain trade needs every party's escrow key before its
      // address can exist — including the arbiter's, which is exactly why they
      // must JOIN before funding. Fails SOFT: a key we cannot derive leaves a
      // named blocker on the funding screen rather than breaking the JOIN.
      let escrowXonly: string | undefined;
      const joinState = client.getState(escrowId);
      if ((joinState?.escrowMode ?? "ecash") === "onchain") {
        try {
          escrowXonly = msBytesToHexLocal((await myEscrowKey(escrowId)).xonly);
        } catch (e) {
          console.warn("[chama] couldn't derive an escrow key for this JOIN:", e);
        }
      }
      const result = await client.joinEscrow(escrowId, role, {
        ...opts,
        ...(escrowXonly ? { escrowXonly } : {}),
      });
      saveEscrowId(escrowId, stateRef.current?.pubkey ?? null);
      vibrate([30, 20, 30]);
      return result;
    } catch (e: any) {
      // Swallow known duplicate/stale errors — they fire when a user reloads
      // a trade they already joined and the state has advanced past OPEN.
      // Engine strings: "Cannot JOIN in state <x>" and
      // same-role duplicate JOIN echoes. Opposite-role self-joins must
      // surface as real errors; otherwise a seller can tap "Join as Buyer"
      // and see a false-success path on their own listing.
      const msg = errorText(e, "");
      const latest = client.getState(escrowId);
      const currentPubkey = stateRef.current?.pubkey ?? null;
      const alreadyInRequestedRole =
        !!currentPubkey && latest?.participants?.[role] === currentPubkey;
      if (msg.includes("Cannot JOIN") || msg.includes("TERMINAL") ||
          ((e?.code === "ALREADY_PARTICIPANT" || msg.includes("already a participant")) &&
            alreadyInRequestedRole)) {
        console.debug("[chama] Join suppressed:", msg);
        saveEscrowId(escrowId, stateRef.current?.pubkey ?? null);
        return client.getState(escrowId)!;
      }
      throw e;
    }
  }, [myEscrowKey, requireRestorableEscrowKey]);

	  const requireBridge = (): EscrowFedimintBridge => {
	    if (!bridgeRef.current && clientRef.current && fedimintRef.current && signerRef.current) {
	      const fedimint = fedimintRef.current;
	      if (fedimint.isInitialized() && fedimint.isJoined()) {
	        console.debug("[chama] Rebuilding missing Fedimint bridge from live wallet refs");
	        bridgeRef.current = new EscrowFedimintBridge(
	          clientRef.current,
	          fedimint,
	          signerRef.current,
	        );
	      }
	    }
	    if (!bridgeRef.current) {
	      throw new Error(
	        "Fedimint wallet not ready — join a federation before locking or claiming"
	      );
	    }
    return bridgeRef.current;
  };

  const lockAndPublishAction = useCallback(async (
    escrowId: string,
    opts: { savedHandleId?: string; paymentDetailsInChat?: boolean; selectedItems?: SelectedMenuItem[]; buyerPubkey?: string } = {},
  ) => {
    const client = requireClient();
    const bridge = requireBridge();
    try {
      // v2.3: fold in the consensus-safe substitution-grace override (if the
      // power-user card set one) so it rides into the signed LOCK. Absent ⇒
      // legacy 4h default.
      const graceOverride = readSubstitutionGraceOverride();
      // §0.3: hand the bridge a chain-verified bonded set so it does not have
      // to trust the creator's CREATE stamp. This is the SYNCHRONOUS 12h pool
      // cache — deliberately not a network fetch, because nothing may block or
      // fail the money path for a preference check. No cache ⇒ null ⇒ the
      // bridge ignores the stamp and uses the legacy deterministic pick.
      const lockState = client.getState(escrowId);
      const verifiedBondedArbiters = lockState?.community
        ? bondedArbitersForCommunity(readCachedCommunityBonds(lockState.community) ?? [])
        : null;
      const result = await bridge.lockAndPublish(escrowId, {
        ...opts,
        ...(graceOverride !== null ? { substitutionGraceSeconds: graceOverride } : {}),
        ...(verifiedBondedArbiters && verifiedBondedArbiters.length > 0
          ? { verifiedBondedArbiters }
          : {}),
      });
      vibrate([60, 30, 60, 30, 120]);
      // Refresh balance after spending ecash
      refreshBalanceRef.current?.().catch(() => {});
      return result;
    } catch (e: any) {
      const msg = errorText(e, "");
      if (msg.includes("Cannot LOCK") || msg.includes("TERMINAL")) {
        console.debug("[chama] Lock suppressed:", msg);
        return client.getState(escrowId)!;
      }
      throw e;
    }
  }, []);

  const lockAndPublishWithEcashAction = useCallback(async (
    escrowId: string,
    oobNotes: string,
    opts: { savedHandleId?: string; paymentDetailsInChat?: boolean; selectedItems?: SelectedMenuItem[]; buyerPubkey?: string; recoveryLane?: "sdk" | "fedi" } = {},
  ) => {
    const client = requireClient();
    const bridge = requireBridge();
    try {
      const graceOverride = readSubstitutionGraceOverride();
      const result = await bridge.lockAndPublishWithEcash(escrowId, oobNotes, {
        ...opts,
        ...(graceOverride !== null ? { substitutionGraceSeconds: graceOverride } : {}),
      });
      vibrate([60, 30, 60, 30, 120]);
      refreshBalanceRef.current?.().catch(() => {});
      return result;
    } catch (e: any) {
      const msg = errorText(e, "");
      if (msg.includes("Cannot LOCK") || msg.includes("TERMINAL")) {
        console.debug("[chama] Lock suppressed:", msg);
        return client.getState(escrowId)!;
      }
      throw e;
    }
  }, []);

  // Hard-failure signatures — errors we treat as red-toast worthy.
  // These mean the claim will NEVER succeed; retrying won't help.
  // Anything NOT on this list is assumed transient (federation may settle later).
  const isHardClaimFailure = (msg: string): boolean => {
    return msg.includes("not the winner") ||
           msg.includes("not APPROVED") ||
           msg.includes("Not enough shares") ||
           msg.includes("No lock data") ||
           msg.includes("hash mismatch") ||
           msg.includes("Notes hash mismatch") ||
           msg.includes("shares may be corrupted") ||
           msg.includes("You are not");
  };

  // Stale-state signatures — these mean the action was a no-op because state
  // already advanced. Suppress silently (same behavior as pre-v0.1.62).
  //
  // v0.1.66.34: tightened from substring matches on "already"/"Cannot"
  // to specific state-machine error signatures. The previous predicate
  // matched JavaScript TypeErrors like "Cannot read properties of
  // undefined" — those are real bugs we want surfaced, not staleness.
  const isStaleClaim = (msg: string): boolean => {
    return msg.includes("already claimed") ||
           msg.includes("Cannot claim in state") ||
           msg.includes("Cannot CLAIM") ||
           msg.includes("TERMINAL_STATE");
  };

  /**
   * Poll the wallet balance, watching for an inbound delta that looks like
   * the claim settling. Runs for ~120 seconds or until we see it.
   *
   * Resolves once with either "success" (if balance grew by expected amount)
   * or "timeout" (if it didn't). Never rejects — this is a best-effort check.
   */
  const startClaimWatchdog = useCallback((
    escrowId: string,
    balanceBefore: number,
    expectedDeltaMsats: number,
  ): Promise<"success" | "timeout"> => {
    return new Promise((resolve) => {
      const fedimint = fedimintRef.current;
      if (!fedimint) { resolve("timeout"); return; }

      // Tolerance: accept any delta >= 90% of expected. Fedimint settles can
      // have tiny variances from fee routing, and we'd rather false-positive
      // a success than false-negative it into timeout territory.
      const threshold = Math.floor(expectedDeltaMsats * 0.9);
      const maxTicks = 24;       // 24 * 5s = 120s
      const tickMs = 5_000;
      let ticks = 0;

      const check = async () => {
        // v0.1.66.34: bail out if the hook unmounted while we were
        // asleep. Resolving as "timeout" keeps the promise chain in
        // the claim action sane without leaking state updates into a
        // stale component.
        if (!mountedRef.current) { resolve("timeout"); return; }
        ticks++;
        try {
          const now = await fedimint.getBalance();
          if (!mountedRef.current) { resolve("timeout"); return; }
          updateFedimint({ balanceMsats: now });
          const delta = now - balanceBefore;
          if (delta >= threshold) {
            resolve("success");
            return;
          }
        } catch (e) {
          console.debug("[chama] watchdog getBalance threw:", e);
        }
        if (ticks >= maxTicks) {
          resolve("timeout");
          return;
        }
        setTimeout(check, tickMs);
      };

      setTimeout(check, tickMs);
    });
  }, [updateFedimint]);

  const claimAndRedeemAction = useCallback(async (escrowId: string) => {
    const client = requireClient();
    const bridge = requireBridge();
    const fedimint = fedimintRef.current;
    // v0.1.66.31: wrap notify so phase:success triggers COMPLETE publish.
    // Best-effort — errors are swallowed (COMPLETE is advisory; the
    // reconciliation hook in loadEscrow will retry on next app reload).
    const userNotify = config?.onClaimProgress;
    const notify = (progress: ClaimPhase) => {
      userNotify?.(progress);
      if (progress.phase === "success") {
        clientRef.current?.complete(progress.escrowId).catch(e =>
          console.debug("[chama] post-claim COMPLETE publish failed:", (e as Error)?.message || e)
        );
      }
    };

    // Snapshot balance before we touch anything, so the watchdog knows
    // what "before" meant. If we can't read balance, the watchdog just
    // times out and the user sees the neutral info toast. No drama.
    let balanceBefore = 0;
    try {
      if (fedimint) balanceBefore = await fedimint.getBalance();
    } catch {}

    // Expected amount back: current Fedi/ecash claims settle the whole
    // reconstructed token. Fee fields remain part of the protocol record,
    // but must not reduce this expectation until actual payout fan-out can
    // split proceeds safely.
    const state = client.getState(escrowId);
    const expectedDeltaMsats = state ? state.amountMsats : 0;

    const finishWhenBalanceConfirms = (viaWatchdog: boolean) => {
      startClaimWatchdog(escrowId, balanceBefore, expectedDeltaMsats).then(
        (outcome) => {
          if (outcome === "success") {
            // The bridge can time out after Fedimint has accepted the notes.
            // Balance growth is the proof that THIS wallet received them; once
            // observed, retire the crash-recovery bearer note immediately.
            // Leaving it in the stash lets the next boot replay an already
            // consumed note and falsely surface it as a stranded claim.
            clearPendingRedemption(escrowId);
            recordClaimCredit(escrowId, expectedDeltaMsats);
            vibrate([100, 50, 100, 50, 200]);
            refreshBalanceRef.current?.().catch(() => {});
            notify?.({
              phase: "success",
              escrowId,
              deltaMsats: expectedDeltaMsats,
              viaWatchdog,
            });
          } else {
            notify?.({ phase: "timeout", escrowId });
          }
        },
        (err) => {
          console.warn("[chama] watchdog rejected unexpectedly:", err);
          notify?.({ phase: "timeout", escrowId });
        },
      );
    };

    notify?.({ phase: "submitted", escrowId });

    try {
      const result = await bridge.claimAndRedeem(escrowId);
      // The bridge can resolve as soon as redeemEcash is accepted, before
      // the wallet balance stream has fully caught up. Keep legacy callers
      // from auto-publishing COMPLETE until the same watchdog sees money.
      refreshBalanceRef.current?.().catch(() => {});
      notify?.({
        phase: "watching",
        escrowId,
        reason: "Waiting for federation balance confirmation",
      });
      finishWhenBalanceConfirms(false);
      return result;
    } catch (e: any) {
      const msg = errorText(e);

      // A published CLAIM is not proof that the wallet received the ecash.
      // The bridge marks terminal mint outcomes separately; propagate those
      // so the payout orchestrator can run its absolute-balance cover check
      // and, when no matching credit exists, show the honest terminal error.
      // The unresolved redemption record remains available for recovery.
      if (
        e?.claimPublished &&
        e?.settlementFailed &&
        e?.code === "ALREADY_SPENT_UNCONFIRMED"
      ) {
        // Native reissue can finish just after the request boundary, then a
        // duplicate/retry reports the now-consumed note as already spent.
        // Do not turn that transport race into a loss alarm: watch the balance
        // captured before this claim. Growth clears the recovery note above;
        // no growth leaves it intact and still fails closed.
        console.warn(
          "[chama] Claim note was consumed; checking this wallet for the matching credit:",
          msg,
        );
        notify?.({ phase: "watching", escrowId, reason: msg });
        finishWhenBalanceConfirms(true);
        return client.getState(escrowId)!;
      }

      if (e?.claimPublished && e?.settlementFailed) {
        console.error(
          "[chama] Claim published, but wallet settlement was not confirmed:",
          msg,
        );
        notify?.({ phase: "failure", escrowId, reason: msg });
        throw e;
      }

      // v0.1.63: partial-success claim — chain correct, redeem in flight
      // ─────────────────────────────────────────────────────────────────
      // The bridge publishes CLAIM before calling redeemWithRetry. If the
      // redeem throws after CLAIM is on relays, the bridge wraps the error
      // with {claimPublished: true}. Treat this as "watching" — the chain
      // is correct, and the balance watchdog will either see the sats
      // land or time out gracefully. No red toast.
      if (e?.claimPublished) {
        console.warn(
          "[chama] Claim published, redeem failed — starting balance watchdog:",
          msg,
        );
        notify?.({ phase: "watching", escrowId, reason: msg });
        finishWhenBalanceConfirms(true);
        return client.getState(escrowId)!;
      }

      // Stale state (escrow already past APPROVED from a relay echo, etc.)
      // — silently return the current local state. No toast.
      if (isStaleClaim(msg)) {
        console.debug("[chama] Claim suppressed (stale):", msg);
        return client.getState(escrowId)!;
      }

      // Hard failure — notify, then re-throw for the UI to red-toast.
      if (isHardClaimFailure(msg)) {
        notify?.({ phase: "failure", escrowId, reason: msg });
        throw e;
      }

      // v0.3.1 Phase 1: typed bridge errors propagate. FED_PROBE_FAILED
      // (federation unreachable at probe time) and FED_MISMATCH (wallet
      // is on a different fed than the trade's notes) are structural
      // bridge failures, not network hiccups. They have a clean retry
      // semantic — once the fed is reachable / the user switches feds,
      // the same claim works. Propagating them as throws lets
      // claim-and-payout route them to the new `claim-bridge-threw`
      // terminal with a Try-again affordance, instead of silently
      // dropping into the in-flight watchdog (which is useless here
      // because the bridge bailed before any redeem happened).
      if (e?.code === "FED_PROBE_FAILED" || e?.code === "FED_MISMATCH") {
        notify?.({ phase: "failure", escrowId, reason: msg });
        throw e;
      }

      // Probably transient (worker timeout, RPC hiccup, "fetch failed", etc.)
      // The federation very likely IS processing the redeem. Start watching
      // balance instead of throwing.
      console.warn(
        "[chama] Claim bridge threw — treating as in-flight, watching balance.",
        msg,
      );
      notify?.({ phase: "watching", escrowId, reason: msg });

      // Kick the watchdog off, but return immediately so the UI doesn't hang.
      // When watchdog resolves, we notify success/timeout.
      finishWhenBalanceConfirms(true);

      // Return the local state so the UI doesn't show an error state.
      // The state will update naturally as the CLAIM event echoes back
      // from relays (if the bridge managed to publish it before the
      // timeout) or from the next loadEscrow.
      return client.getState(escrowId)!;
    }
  }, [config?.onClaimProgress, startClaimWatchdog]);

  // Forward-reference refreshBalance from within lock/claim actions
  const refreshBalanceRef = useRef<(() => Promise<void>) | null>(null);

  const atomicReleaseRef = useRef<((id: string, address?: string) => Promise<SettlementPayload>) | null>(null);
  const voteAction = useCallback(async (escrowId: string, outcome: Outcome, payoutAddress?: string) => {
    const client = requireClient();
    try {
      const trade = client.getState(escrowId);
      const viewer = await client.getPubkey();
      const principal = trade && (trade.participants.buyer === viewer || trade.participants.seller === viewer);
      const payout = trade?.lock.onchain && principal && outcome === Outcome.RELEASE
        ? await atomicReleaseRef.current!(escrowId, payoutAddress) : undefined;
      const result = await client.vote(escrowId, outcome, payout);
      vibrate(outcome === Outcome.RELEASE ? [80, 40, 80] : [60, 30, 60, 30, 60]);
      return result;
    } catch (e: any) {
      // v1.2.2 vote-freeze fix: previously this branch silently
      // returned the current state on duplicate/stale errors, which
      // fired the App's success toast as if the tap had published
      // a vote — leaving sellers staring at the same screen wondering
      // if anything happened. Now we re-throw a typed error so the
      // App's onVote handler can show an info toast distinct from a
      // real publish error. State-machine semantics are unchanged:
      // the duplicate/stale event was rejected, and the caller can
      // still recover the current state via getState if needed.
      const msg = errorText(e, "");
      const suppressed = suppressedVoteError(msg, client.getState(escrowId));
      if (suppressed) {
        console.debug("[chama] Vote suppressed:", msg, { escrowId,
          status: suppressed.currentState?.status, votes: suppressed.currentState?.votes,
          seats: suppressed.currentState?.participants });
        throw suppressed;
      }
      throw e;
    }
  }, []);

  const sendChat = useCallback(async (
    escrowId: string,
    message: string | { message: string; attachments?: ChatImageAttachment[] },
  ) => {
    const client = requireClient();
    await signerAction("sendMessage", () => client.sendChat(escrowId, message));
    vibrate(15); // Subtle tap
  }, []);

  const cancelAction = useCallback(async (escrowId: string, reason?: string) => {
    const client = requireClient();
    const result = await client.cancel(escrowId, reason);
    vibrate([50, 100]);
    return result;
  }, []);

  const loadEscrow = useCallback(async (
    escrowId: string,
    opts: { repairFromCache?: boolean; userAction?: boolean; creator?: string } = {},
  ) => {
    const client = requireClient();
    // Loading a trade by ID is a deliberate "bring it back" — clear any
    // forgotten-denylist entry so it can surface and persist again.
    unforgetEscrowId(escrowId, stateRef.current?.pubkey ?? null);
    forgottenIdsRef.current.delete(escrowId);
    setState(prev => ({ ...prev, loading: true }));
    try {
      const result = await client.loadEscrow(escrowId, opts);
      if (result) saveEscrowId(escrowId, stateRef.current?.pubkey ?? null);
      setState(prev => ({ ...prev, loading: false }));
      return result;
    } catch (e) {
      setState(prev => ({
        ...prev,
        loading: false,
        error: e instanceof Error ? e.message : String(e),
      }));
      if (isSignerApprovalError(e)) throw e;
      return null;
    }
  }, []);

  /** Why the last loadEscrow for this id came back empty — so a caller can
   *  tell "this history is gone" apart from "the relays returned a chain with
   *  holes". Sync + fail-soft (no client ⇒ null). */
  const getLoadFailure = useCallback((escrowId: string): LoadFailure | null => {
    try {
      return clientRef.current?.getLastLoadFailure(escrowId) ?? null;
    } catch {
      return null;
    }
  }, []);

  const rebroadcastEscrow = useCallback(async (escrowId: string) => {
    const client = requireClient();
    // Heal in BOTH directions. The old behavior only PUSHED the cached chain
    // out — so a client stuck on a stale state (e.g. Fedi showing LOCKED while
    // the counterparty already published RESOLVE/COMPLETE) never pulled the
    // missing tail IN, and the heal silently no-op'd. Pull first (loadEscrow
    // re-fetches from relays, merges with cache, replays to current), THEN push
    // our cache out so a counterparty missing OUR events heals too. Converges
    // whichever side is behind. A heal is an explicit user action, so the pull
    // may rebuild from the durable cache (unlike background discovery).
    try {
      await client.loadEscrow(escrowId, { repairFromCache: true, userAction: true });
    } catch (e) {
      if (isSignerApprovalError(e)) throw e;
      console.debug(`[chama] heal: pull for ${escrowId} failed; pushing cache anyway`, e);
    }
    return client.rebroadcastEscrow(escrowId);
  }, []);

  /** Manually re-run active relay discovery for the signed-in npub and hydrate
   *  any of its trades missing from the local list. Returns how many were
   *  added. Same union-only, denylist-aware path that runs at connect — exposed
   *  for an on-demand "refresh my trades" pull. */
  const refreshMyTrades = useCallback(async (): Promise<number> => {
    const client = requireClient();
    const pk = stateRef.current?.pubkey;
    if (!pk) return 0;
    setState(prev => ({ ...prev, loading: true }));
    try {
      return await discoverAndLoadMyTrades(client, pk, forgottenIdsRef.current);
    } finally {
      setState(prev => ({ ...prev, loading: false }));
    }
  }, []);

  /** INSTRUMENT-FIRST (Fedi round 3): run the pubkey-independent `#d`
   *  transport control. Thin pass-through to the client so the Advanced
   *  debug card can probe one known escrow id without the signer. */
  const probeFetchById = useCallback(async (escrowId: string) => {
    return requireClient().probeFetchById(escrowId);
  }, []);

  const purchaseFromListing = useCallback(async (parent: EscrowState, quantity: number) => {
    const client = requireClient();
    const result = await client.purchaseFromListing(parent, quantity);
    saveEscrowId(result.escrowId, stateRef.current?.pubkey ?? null);
    return result;
  }, []);

  // ── Tier 2.1: the on-chain escrow plumbing ────────────────────────────────
  //
  // Three actions, in the order a trade uses them:
  //   myEscrowKey    — derive + publish this party's key (address needs all 3)
  //   onchainFunding — recompute the address, ask the chain if it is funded
  //   publishOnchainLock — LOCK once the deposit is confirmed
  //
  // Every one of them recomputes locally. Nothing here trusts a wire-supplied
  // address, because funding is irreversible.

  /** This user's escrow key for a trade, derived from the seed. */
  /** Recompute the escrow address from the keys published so far.
   *
   *  ⚠ Returns blockers rather than an address when a key is missing — most
   *  often the arbiter's, who must JOIN before an on-chain trade can be funded
   *  at all. Never guesses, never invents an address. */
  const onchainFundingPlan = useCallback((escrowId: string) => {
    const client = requireClient();
    const state = client.getState(escrowId);
    if (!state) throw new Error("Escrow not loaded");
    const terms = state.onchainFundingTerms;
    if (!terms) {
      const arbiter = fundingArbiter(state);
      const cached = state.community ? readCachedCommunityBonds(state.community) ?? [] : [];
      const bond = cached.find(b => b.npub === arbiter && b.funded && b.active);
      // Missing-key prompts remain reachable; zero height deliberately makes
      // an address impossible until the funder's signed terms arrive.
      return resolveFundingPlan({ buyerXonly: state.escrowKeys?.[Role.BUYER], sellerXonly: state.escrowKeys?.[Role.SELLER],
        arbiterXonly: state.escrowKeys?.[Role.ARBITER] ?? bond?.ownerXonly, funder: onchainFunder(state),
        refundLockUntil: 0, disputeCsvBlocks: DISPUTE_CSV_BLOCKS, network: ESCROW_NETWORK });
    }
    if (fundingTermsError(state, terms, Math.floor(Date.now() / 1000))) {
      return { ready: false as const, blockers: ["invalid-key" as const] };
    }
    if (terms.network !== ESCROW_NETWORK_LABEL) throw new Error("Wrong Bitcoin network");
    return resolveFundingPlan({ ...terms, network: ESCROW_NETWORK });
  }, []);

  /** The funder's cash choice for an on-chain trade: this device's copy, or
   *  the encrypted copy another of their devices left on relays. Null when
   *  neither can be found, never an error: callers are past the deposit. */
  const cashChoiceLookups = useRef(new Set<string>());
  const restoreCashChoice = useCallback(async (escrowId: string) => {
    const local = getOnchainPaymentChoice(escrowId);
    if (local) return local;
    const client = clientRef.current;
    const signer = signerRef.current;
    if (!client || !signer) return null;
    const copy = await fetchCashChoiceCopy({ escrowId, signer, query: filter => client.queryOnce(filter as never, 6000) });
    if (!copy) return null;
    try { return writeOnchainPaymentChoice(escrowId, copy); } catch { return copy; }
  }, []);

  const prepareOnchainFunding = useCallback(async (escrowId: string, opts: { savedHandleId?: string } = {}) => {
    const client = requireClient();
    const trade = client.getState(escrowId);
    if (!trade || trade.escrowMode !== "onchain") throw new Error("Not an on-chain trade");
    assertOnchainFundingWindow(trade);
    const role = onchainFunder(trade);
    const cashLeg = needsTradePaymentDetails(trade);
    // Terms published earlier (another device, an older version): only a new
    // choice of where the cash goes is left to record before the LOCK.
    if (trade.onchainFundingTerms && !(cashLeg && opts.savedHandleId)) return;
    if (!trade.onchainFundingTerms && preLockDeadline(trade)?.lapsed) throw new Error("The lock window ended. Post the offer again to use a new address.");
    if (trade.participants[role] !== await client.getPubkey()) throw new Error("Only the funder can commit funding terms");
    // Jet (6.4.31): where the cash goes is agreed before any sats can move.
    // The address only exists after the JOIN below, so check and keep the
    // choice first; publishOnchainLock reveals it to buyer and arbiter.
    if (cashLeg) {
      assertTradePaymentDetails(trade, opts);
      const choice = saveOnchainPaymentChoice(escrowId, getSavedHandle(opts.savedHandleId!)!);
      // Any device signed in as the funder may publish the LOCK, so keep an
      // encrypted copy on relays for them. Refused before the address exists.
      const signer = signerRef.current;
      if (!signer) throw new Error("Sign in again to save where the cash goes. No sats moved.");
      await publishCashChoiceCopy({ escrowId, choice, signer, publish: event => client.publishRaw(event) });
    }
    if (trade.onchainFundingTerms) return;
    // M10: the deposit address appears only after this JOIN, so the funder's
    // refund key must be restorable on another device before anyone can pay.
    await requireRestorableEscrowKey(client);
    const fetchJson = esploraFetcher(defaultEsploraBase(ESCROW_NETWORK), { network: ESCROW_NETWORK });
    const tip = await esploraTipHeight(fetchJson);
    const keys = trade.escrowKeys ?? {};
    let arbiterBond;
    let arbiterXonly = keys[Role.ARBITER];
    if (!arbiterXonly) {
      const events = await readCommunityBondEvents(trade.community!, filter => client.queryOnce({ ...filter, authors: [fundingArbiter(trade)!] }, 6000));
      let bond;
      for (const announcement of selectLatestAnnouncements(events).filter(a => a.npub === fundingArbiter(trade) && a.community === trade.community)) {
        const verified = await verifyBondAnnouncement(announcement, { network: ESCROW_NETWORK, fetchJson, tipHeight: tip });
        if (verified?.funded && verified.active) { bond = verified; break; }
      }
      if (!bond?.funded || !bond.active || !bond.signedEvent) throw new Error("The arbiter's signed, funded bond could not be verified");
      arbiterXonly = bond.ownerXonly;
      arbiterBond = bond.signedEvent;
    }
    const plan = resolveFundingPlan({ buyerXonly: keys[Role.BUYER], sellerXonly: keys[Role.SELLER],
      arbiterXonly, funder: role, refundLockUntil: tip + REFUND_CLTV_BLOCKS,
      disputeCsvBlocks: DISPUTE_CSV_BLOCKS, network: ESCROW_NETWORK });
    if (!plan.ready) throw new Error("Waiting for the participants' published keys");
    const current = client.getState(escrowId);
    if (!current || onchainFundingInputsChanged(trade, current)) throw new Error("The order changed while preparing the deposit. Reopen it before paying.");
    assertOnchainFundingWindow(current);
    // The address is returned to the UI only AFTER this signed JOIN is published.
    await client.joinEscrow(escrowId, role, { fundingTerms: {
      address: plan.address, buyerXonly: msBytesToHexLocal(plan.params.buyerXonly),
      sellerXonly: msBytesToHexLocal(plan.params.sellerXonly), arbiterXonly: msBytesToHexLocal(plan.params.arbiterXonly),
      funder: role, refundLockUntil: plan.params.refundLockUntil,
      disputeCsvBlocks: DISPUTE_CSV_BLOCKS, network: ESCROW_NETWORK_LABEL,
      ...(arbiterBond ? { arbiterBond } : {}),
    } });
  }, [requireRestorableEscrowKey]);

  /** Ask the chain whether the escrow is funded, at OUR recomputed address. */
  const checkOnchainFundingFresh = useCallback(async (escrowId: string) => {
    const client = requireClient();
    const state = client.getState(escrowId);
    if (!state) throw new Error("Escrow not loaded");
    const plan = onchainFundingPlan(escrowId);
    // A funder on another device: pick up the cash choice kept on relays once
    // per session, so this device doesn't ask again or lock without it.
    if (state.status === EscrowStatus.CREATED && needsTradePaymentDetails(state) && !cashChoiceLookups.current.has(escrowId)
      && state.participants[onchainFunder(state)] === stateRef.current?.pubkey && !getOnchainPaymentChoice(escrowId)) {
      cashChoiceLookups.current.add(escrowId);
      await restoreCashChoice(escrowId);
    }
    const observation = await observeOnchainAttention(state,
      esploraFetcher(defaultEsploraBase(ESCROW_NETWORK), {network:ESCROW_NETWORK, timeoutMs:SETTLEMENT_EXPLORER_TIMEOUT_MS}),
      stateRef.current?.onchainObservations?.get(escrowId));
    setState(current => ({...current, onchainObservations: new Map(current.onchainObservations).set(escrowId, observation)}));
    if (!plan.ready) return { observation, plan, verdict: null as null | ReturnType<typeof verifyFunding>, depositStatus: "waiting" as const };
    const fetchJson = esploraFetcher(defaultEsploraBase(ESCROW_NETWORK), { network: ESCROW_NETWORK, timeoutMs: SETTLEMENT_EXPLORER_TIMEOUT_MS });
    const tipHeight = await esploraTipHeight(fetchJson);
    // A signed future refund is not a completed refund. Verify the actual
    // confirmed spend before letting either room call it done.
    const refundSpend = await observedRefundSpend(state.onchainFundingTerms!, state.settlements ?? [], fetchJson);
    if (refundSpend) return { observation, plan, verdict: null, refundVerified: refundSpend.confirmed, refundPending: !refundSpend.confirmed, tipHeight, depositStatus: "confirmed" as const };
    if (tipHeight >= state.onchainFundingTerms!.refundLockUntil) throw new Error("The deposit's refund deadline has passed; do not send the counterpayment");
    if (state.lock.onchain) {
      const invalid = onchainLockError(state, state.lock.onchain, Math.floor(Date.now() / 1000));
      if (invalid) throw new Error(invalid);
    }
    // Bond ownership was authenticated by the frozen signed announcement.
    // Do not require its deposit to remain unspent: renewal/reclaim cannot
    // change the key that owns this already-created escrow or stop settlement.
    // M7: this read is what tells the counterparty to send. It needs two
    // explorers to agree and the escrow confirmation depth, not the first
    // host to answer at one block.
    const fundingMinConfs = escrowFundingMinConfs(ESCROW_NETWORK);
    const found = await findCorroboratedEscrowFunding({ network: ESCROW_NETWORK,
      address: plan.address,
      minConfs: fundingMinConfs,
      timeoutMs: SETTLEMENT_EXPLORER_TIMEOUT_MS,
    });
    if (found.length === 0) {
      // Anything listed but not yet counted (in the mempool, short of the
      // required depth, or not yet agreed) is still confirming.
      const pending = await fetchJson(`/address/${plan.address}/utxo`);
      if (Array.isArray(pending) && pending.length > 0) {
        return { observation, plan, verdict: null, tipHeight, depositStatus: "seen" as const };
      }
    }
    if (found.length && !escrowDepositWindowSafe({ refundLockUntil: state.onchainFundingTerms!.refundLockUntil,
      fundingHeights: found.map(f => f.blockHeight!), tipHeight,
      awaitingCounterpayment: state.status !== EscrowStatus.APPROVED && state.status !== EscrowStatus.CLAIMED && state.status !== EscrowStatus.COMPLETED })) {
      throw new Error("The deposit's refund deadline is too close for safe counterpayment. Use the on-chain recovery controls.");
    }
    const verdict = verifyFunding({
      utxos: found.map((f) => f.utxo),
      expectedSats: BigInt(Math.floor((state.joinHolds?.[Role.BUYER]?.amountMsats ?? state.amountMsats) / 1000)),
      minConfs: fundingMinConfs,
    });
    // The named outpoint must really be among the confirmed outputs; totals
    // may include several deposits, as settlement sweeps them all.
    if (state.lock.onchain && !found.some(f => f.utxo.txid === state.lock.onchain!.fundingTxid
      && f.utxo.index === state.lock.onchain!.fundingVout)) throw new Error("Committed funding output is unavailable");
    return { observation, plan, verdict, tipHeight, depositStatus: found.length ? "confirmed" as const : "waiting" as const };
  }, [onchainFundingPlan, restoreCashChoice]);
  const sharedOnchainFundingRead = useRef(createSharedChainRead<Awaited<ReturnType<typeof checkOnchainFundingFresh>>>());
  /** The same read, shared by every screen and background check asking about
   *  this trade in its current state (see shared-chain-read.ts). */
  const checkOnchainFunding = useCallback((escrowId: string) => {
    const trade = clientRef.current?.getState(escrowId);
    const key = JSON.stringify([stateRef.current?.pubkey, defaultEsploraBase(ESCROW_NETWORK), escrowId, trade?.status, trade?.lock.onchain?.fundingTxid, trade?.lock.onchain?.fundingVout,
      trade?.onchainFundingTerms?.refundLockUntil, trade?.onchainRefundClaimed, trade?.settlements?.length ?? 0]);
    return sharedOnchainFundingRead.current(key, () => checkOnchainFundingFresh(escrowId));
  }, [checkOnchainFundingFresh]);

  /** Publish the on-chain LOCK once the deposit is confirmed.
   *
   *  ⚠ Re-verifies the funding itself rather than trusting a caller's "it's
   *  funded" — a LOCK published against an unfunded address tells a counterparty
   *  their money is safe when it is not, which is the worst lie this system can
   *  tell. */
  // Oct 28 mainnet: repeated taps plus the background recovery signed three
  // LOCKs for one deposit. One LOCK per trade: callers share the attempt in
  // flight, and nothing is signed once this device has seen a LOCK.
  const onchainLockInFlight = useRef(new Map<string, Promise<EscrowState>>());
  const publishOnchainLock = useCallback((escrowId: string) => {
    const pending = onchainLockInFlight.current.get(escrowId);
    if (pending) return pending;
    const attempt = publishOnchainLockOnce(escrowId)
      .finally(() => onchainLockInFlight.current.delete(escrowId));
    onchainLockInFlight.current.set(escrowId, attempt);
    return attempt;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkOnchainFundingFresh, restoreCashChoice]);
  const publishOnchainLockOnce = async (escrowId: string): Promise<EscrowState> => {
    const client = requireClient();
    const state = client.getState(escrowId);
    if (!state) throw new Error("Escrow not loaded");
    if ((state.escrowMode ?? "ecash") !== "onchain") {
      throw new Error("This trade is not an on-chain escrow.");
    }
    if (onchainLockAlreadySent(state)) return state;
    // Fresh, not the shared answer: the LOCK re-verifies the chain itself
    // (tip height and refund window included) at the moment it is signed.
    const { plan, verdict, depositStatus, observation } = await checkOnchainFundingFresh(escrowId);
    if (isLateOnchainDeposit(state, observation)) throw new Error("A deposit reached a lapsed trade — recover it using the refund controls.");
    if (!plan.ready) throw new Error("The escrow address isn't ready — a key is still missing.");
    if (!verdict?.funded) {
      throw new Error(
        verdict?.reason === "underfunded"
          ? `The escrow holds ${verdict.amountSats} sats, less than the trade's ${verdict.expectedSats}.`
          : depositStatus === "seen" || verdict?.reason === "unconfirmed"
            ? "The deposit is still confirming."
            : "No confirmed deposit at the escrow address yet.",
      );
    }
    const terms = buildOnchainLockTerms(plan, verdict, ESCROW_NETWORK_LABEL);
    const buyerPubkey = state.participants[Role.BUYER];
    const arbiterPubkey = state.participants[Role.ARBITER];
    if (!buyerPubkey || !arbiterPubkey) throw new Error("Buyer and arbiter must both have joined.");
    // The deposit is on-chain already: reveal the funder's chosen details when
    // this device has them, otherwise lock anyway with the agreed methods plus
    // chat. Never abort a funded lock over a payment detail.
    const chosen = needsTradePaymentDetails(state) ? await restoreCashChoice(escrowId) : null;
    // The explorer check and the cash-choice read awaited above; a LOCK may
    // have arrived meanwhile.
    const latest = client.getState(escrowId);
    if (!latest) throw new Error("Escrow not loaded");
    if (onchainLockAlreadySent(latest)) return latest;
    if (latest.status !== EscrowStatus.CREATED) throw new Error("This trade can no longer be locked.");
    return client.lockEscrow(escrowId, {
      notesHash: "",
      shares: [],
      onchain: terms,
      ...onchainLockHandleParams(chosen),
      selectedItems: state.joinHolds?.[Role.BUYER]?.selectedItems,
      sellerReceivesMsats: (state.joinHolds?.[Role.BUYER]?.amountMsats ?? state.amountMsats) - state.fees.arbiterMsats,
      arbiterFeeMsats: state.fees.arbiterMsats,
      buyerPubkey,
      arbiterPubkey,
    });
  };

  // Seed on launch, discovery and enable, without requiring an own publish.
  useEffect(() => {
    if (!state.connected || !state.pubkey) return;
    const seed = () => {
      const signer = signerRef.current;
      if (signer) void seedOpenTradeWatches(signer, stateRef.current?.escrows.values() ?? []).catch(() => {});
    };
    seed();
    window.addEventListener("chama:background-push-enabled", seed);
    window.addEventListener("chama:resume", seed);
    return () => {
      window.removeEventListener("chama:background-push-enabled", seed);
      window.removeEventListener("chama:resume", seed);
    };
  }, [state.connected, state.pubkey, state.escrows]);

  // M10 keep-alive: while this account has a live on-chain trade or a bond,
  // make sure the relays still hold the seed backup its keys come from. Only
  // ever resends the exact signed backup this device already opened.
  const seedBackupKeptFor = useRef<string | null>(null);
  const seedBackupNextTry = useRef(0);
  useEffect(() => {
    const pubkey = state.pubkey;
    if (!state.connected || !pubkey || state.connectedRelays < 1 || seedBackupKeptFor.current === pubkey) return;
    if (Date.now() < seedBackupNextTry.current) return;
    const signer = signerRef.current, client = clientRef.current;
    if (!signer || !client || signer.requiresUserAction) return;
    const liveOnchain = [...state.escrows.values()].some(trade => trade.escrowMode === "onchain"
      && Object.values(trade.participants).includes(pubkey)
      && trade.status !== EscrowStatus.COMPLETED && trade.status !== EscrowStatus.CANCELLED
      && trade.status !== EscrowStatus.EXPIRED);
    if (!liveOnchain && listCommitmentBonds().length === 0) return;
    seedBackupKeptFor.current = pubkey;
    seedBackupNextTry.current = Date.now() + 5 * 60_000;
    // Background: never ask the person to open a backup copy (Amber's decrypt
    // leaves the page). Anything that needs the signer waits for a trade step.
    void confirmSeedBackupOnRelays(client, signer, { mayPrompt: false }).then(check => {
      // Not confirmed yet (seed not opened, relays slow): try again later.
      if (!check.confirmed && seedBackupKeptFor.current === pubkey) seedBackupKeptFor.current = null;
    });
  }, [state.connected, state.pubkey, state.connectedRelays, state.escrows]);

  // Reconcile committed deposits after launch and as discovered trades arrive.
  // The funder may have sent from another wallet and closed this app before
  // confirmation; keeping this inside the trade page would strand the buyer.
  const lockRecoveryInFlight = useRef(new Set<string>());
  const lockRecoveryNextCheck = useRef(new Map<string, number>());
  useEffect(() => {
    if (!state.connected || !state.pubkey || state.connectedRelays < 1 || signerRef.current?.requiresUserAction) return;
    const scan = () => {
      const current = stateRef.current;
      if (!current?.pubkey || !current.connected || current.connectedRelays < 1) return;
      for (const id of pendingOnchainLockRecoveries(current.escrows.values(), current.pubkey)) {
        const now = Date.now();
        if (lockRecoveryInFlight.current.has(id) || (lockRecoveryNextCheck.current.get(id) ?? 0) > now) continue;
        lockRecoveryNextCheck.current.set(id, now + 30_000);
        lockRecoveryInFlight.current.add(id);
        void checkOnchainFunding(id).then(({ verdict }) =>
          verdict?.funded ? publishOnchainLock(id) : undefined,
        ).catch(error => {
          console.warn(`[chama] on-chain lock recovery for ${id} will retry:`, error);
        }).finally(() => lockRecoveryInFlight.current.delete(id));
      }
    };
    scan();
    const timer = setInterval(scan, 30_000);
    return () => clearInterval(timer);
  }, [state.connected, state.pubkey, state.connectedRelays, state.escrows, checkOnchainFunding, publishOnchainLock]);

  // Observe every loaded on-chain trade even when its room is closed. Keep
  // explorer observations out of consensus state and discard stale sessions.
  useEffect(() => {
    if (!state.connected || !state.pubkey || state.myTradesLoading) return;
    const viewer = state.pubkey;
    let stopped = false;
    let running = false;
    const scan = async () => {
      if (running) return;
      running = true;
      try {
        const trades = [...(stateRef.current?.escrows.values() ?? [])]
          .filter(trade => trade.escrowMode === 'onchain' && Object.values(trade.participants).includes(viewer))
          .sort((a, b) => Number(a.status === EscrowStatus.COMPLETED) - Number(b.status === EscrowStatus.COMPLETED));
        // Never hold a live signature alert behind a slow history explorer read.
        for (const trade of trades) maybeNotifyOnchainAttention(trade, viewer, stateRef.current?.onchainObservations?.get(trade.id));
        for (const trade of trades) {
          if (stopped) return;
          const known = stateRef.current?.onchainObservations?.get(trade.id);
          if (!trade.onchainFundingTerms || known?.payout?.confirmed || known?.refundSpent) continue;
          try {
            const observation = await observeOnchainAttention(trade,
              esploraFetcher(defaultEsploraBase(ESCROW_NETWORK), {network:ESCROW_NETWORK, timeoutMs:SETTLEMENT_EXPLORER_TIMEOUT_MS}), known);
            if (stopped || stateRef.current?.pubkey !== viewer) return;
            setState(current => ({...current, onchainObservations: new Map(current.onchainObservations).set(trade.id, observation)}));
            const latest = stateRef.current?.escrows.get(trade.id);
            if (latest) maybeNotifyOnchainAttention(latest, viewer, observation);
          } catch (error) {
            console.warn(`[chama] Could not check on-chain attention for ${trade.id}:`, error);
          }
        }
      } finally { running = false; }
    };
    void scan();
    const timer = setInterval(() => void scan(), 60_000);
    return () => { stopped = true; clearInterval(timer); };
  }, [state.connected, state.pubkey, state.myTradesLoading]);

  /** Recompute every security-sensitive settlement input locally. */
  const onchainSettlementContext = useCallback(async (escrowId: string, leaf: "coop" | "dispute" = "coop", requestedAddress?: string) => {
    const client = requireClient();
    const trade = client.getState(escrowId);
    if (!trade?.lock.onchain) throw new Error("This trade has no on-chain lock terms.");
    if (trade.status !== EscrowStatus.LOCKED && trade.status !== EscrowStatus.APPROVED && trade.status !== EscrowStatus.CLAIMED
      && trade.status !== EscrowStatus.COMPLETED) {
      throw new Error("Settlement is available only after the outcome is approved.");
    }
    const t = trade.lock.onchain;
    const escrow = buildOnchainEscrow({
      buyerXonly: hexToBytes(t.buyerXonly), sellerXonly: hexToBytes(t.sellerXonly),
      arbiterXonly: hexToBytes(t.arbiterXonly), funder: t.funder,
      refundLockUntil: t.refundLockUntil, disputeCsvBlocks: t.disputeCsvBlocks,
      network: ESCROW_NETWORK,
    });
    if (escrow.address !== t.address) throw new Error("On-chain lock address failed local recomputation.");
    const winner = settlementWinner(trade);
    if (!winner) throw new Error("No payout winner.");
    const winnerXonly = winner.role === Role.BUYER ? t.buyerXonly : t.sellerXonly;
    const fallbackDestination = btcSigner.p2tr(hexToBytes(winnerXonly), undefined, ESCROW_NETWORK).address!;
    const choice = winnerSettlementChoice(trade);
    const destination = requestedAddress === undefined ? choice?.destination || fallbackDestination : requestedAddress.trim() || fallbackDestination;
    try { btcSigner.Address(ESCROW_NETWORK).decode(destination); }
    catch { throw new Error("The on-chain payout address is invalid for this Bitcoin network."); }
    const fetchJson = esploraFetcher(defaultEsploraBase(ESCROW_NETWORK), { network: ESCROW_NETWORK, timeoutMs: SETTLEMENT_EXPLORER_TIMEOUT_MS });
    const found = await findEscrowFundingUtxos({ network: ESCROW_NETWORK,
      address: escrow.address, fetchJson, minConfs: defaultMinConfs(ESCROW_NETWORK),
    });
    const utxos = found.map(f => f.utxo);
    if (utxos.length === 0) throw new Error("No confirmed escrow outputs are available to settle.");
    if (!utxos.some(u => u.txid === t.fundingTxid && u.index === t.fundingVout)) {
      throw new Error("The committed funding output is not available to settle.");
    }
    const feeRate = await esploraRequiredFeeRate(fetchJson);
    let fundingHeight: number | undefined;
    let tipHeight: number | undefined;
    // What this device spends. The coop leaf sweeps everything; the dispute
    // leaf spends only outputs whose appeal wait has passed (H7).
    let spend = utxos;
    if (leaf === "dispute") {
      tipHeight = await esploraTipHeight(fetchJson);
      // H7: the appeal wait runs from the committed deposit. A later deposit
      // (dust sent to keep the window shut) is left behind until it matures,
      // so it can no longer hold the arbiter's payout hostage.
      const selected = disputeSpendSet({ found, committed: { txid: t.fundingTxid, index: t.fundingVout },
        tipHeight, csvBlocks: t.disputeCsvBlocks });
      if (!selected.open) throw new Error(`The appeal window is still open — arbitration unlocks in ${selected.blocksRemaining} block(s).`);
      spend = selected.spend.map(f => f.utxo);
      fundingHeight = selected.fundingHeight;
    }
    return {
      client, trade, escrow, utxos: spend, destination,
      fundingHeight, tipHeight, leaf,
      base: defaultEsploraBase(ESCROW_NETWORK), fetchJson,
      feeSats: settlementBuildFeeSats(feeRate, spend.length, leaf),
      expectation: {
        // Every known output stays known, so a proposal that spends them all
        // (older clients, or a coop sweep) still verifies.
        escrow, utxos, destination,
        maxFeeSats: settlementFeeCeilingSats(leaf, feeRate, utxos.length),
        network: ESCROW_NETWORK, leaf,
        // H7: a later deposit (dust) must not freeze the agreed payout.
        committedOutpoint: { txid: t.fundingTxid, index: t.fundingVout },
        minInputSats: committedEscrowSats(t),
      },
    };
  }, []);

  const onchainRefundAvailable = useCallback(async (escrowId: string) => {
    const trade = requireClient().getState(escrowId);
    if (!trade?.onchainFundingTerms || trade.status === EscrowStatus.COMPLETED) return false;
    const tip = await esploraTipHeight(esploraFetcher(defaultEsploraBase(ESCROW_NETWORK), { network: ESCROW_NETWORK, timeoutMs: SETTLEMENT_EXPLORER_TIMEOUT_MS }));
    return tip >= trade.onchainFundingTerms.refundLockUntil;
  }, []);

  const refundOnchainEscrow = useCallback(async (escrowId: string) => {
    const client = requireClient();
    const trade = client.getState(escrowId);
    const terms = trade?.onchainFundingTerms;
    if (!trade || !terms) throw new Error("No committed on-chain funding terms");
    const role = onchainFunder(trade);
    if (trade.participants[role] !== await client.getPubkey()) throw new Error("Only the funder can refund this deposit");
    const invalid = fundingTermsError(trade, terms, Math.floor(Date.now() / 1000));
    if (invalid || terms.network !== ESCROW_NETWORK_LABEL) throw new Error(invalid ?? "Wrong Bitcoin network");
    const fetchJson = esploraFetcher(defaultEsploraBase(ESCROW_NETWORK), { network: ESCROW_NETWORK, timeoutMs: SETTLEMENT_EXPLORER_TIMEOUT_MS });
    const tipHeight = await esploraTipHeight(fetchJson);
    if (tipHeight < terms.refundLockUntil) throw new Error(`Refund unlocks at block ${terms.refundLockUntil}`);
    // Recover broadcast → COMPLETE failures using the exact journaled txid.
    for (const message of [...(trade.settlements ?? [])].reverse()) {
      const proof = finalRefundSettlementProof(message, terms);
      if (!proof) continue;
      const outspends = await Promise.all(proof.inputs.map(input => fetchJson(`/tx/${input.txid}/outspend/${input.index}`)));
      if (adoptedExpectedSettlementTxid(proof.txid, outspends) === proof.txid) {
        await client.completeOnchain(escrowId, message.raw.id);
        return { txid: proof.txid };
      }
    }
    const escrow = buildOnchainEscrow({ ...terms, buyerXonly: hexToBytes(terms.buyerXonly),
      sellerXonly: hexToBytes(terms.sellerXonly), arbiterXonly: hexToBytes(terms.arbiterXonly), network: ESCROW_NETWORK });
    const found = await findEscrowFundingUtxos({ network: ESCROW_NETWORK, address: escrow.address, fetchJson, minConfs: defaultMinConfs(ESCROW_NETWORK) });
    const utxos = found.map(f => f.utxo);
    if (!utxos.length) throw new Error("No confirmed deposit available to refund");
    const key = await myEscrowKey(escrowId);
    if (!signingKeyMatchesRole(key.xonly, role, terms)) throw new Error("This device's seed does not own the committed funder key");
    const destination = btcSigner.p2tr(key.xonly, undefined, ESCROW_NETWORK).address!;
    const feeRate = await esploraRequiredFeeRate(fetchJson);
    const expectation = { escrow, utxos, destination, leaf: "refund" as const, tipHeight,
      network: ESCROW_NETWORK, maxFeeSats: settlementFeeCeilingSats("refund", feeRate, utxos.length) };
    const psbt = buildSettlementPsbt({ ...expectation, feeSats: settlementBuildFeeSats(feeRate, utxos.length, "refund"),
      lockTime: terms.refundLockUntil });
    const check = verifySettlementPsbt(psbt, expectation);
    if (!check.ok) throw new Error(check.failures.join("; "));
    const signed = coSignSettlement(psbt, key.priv);
    const rawTx = finalizeSettlement([signed], { escrow, leaf: "refund" });
    const proof = await client.sendSettlement(escrowId, { psbt: signed, role, leaf: "refund", final: true });
    const txid = await esploraBroadcast(defaultEsploraBase(ESCROW_NETWORK), rawTx);
    await client.completeOnchain(escrowId, proof.raw.id);
    return { txid };
  }, [myEscrowKey]);

  /** Read-only: opening a trade must never publish a payout proposal. */
  const checkOnchainSettlement = useCallback(async (escrowId: string) => {
    const trade = requireClient().getState(escrowId);
    if (!trade) throw new Error("Escrow not loaded");
    const choice = winnerSettlementChoice(trade);
    if (!choice) throw new Error("Waiting for the winner to choose where the sats go.");
    const arbitrated = !!(trade.settlementStalled || trade.resolvedMajority?.includes(Role.ARBITER));
    const ctx = await onchainSettlementContext(escrowId, arbitrated ? "dispute" : "coop");
    const psbt = (arbitrated ? selectVerifiedArbiterSettlement : selectVerifiedCoopSettlement)(choice.messages, ctx.expectation);
    if (!psbt) throw new Error("The chosen payout no longer passes the settlement checks.");
    const pubkey = await ctx.client.getPubkey();
    const role = Object.values(Role).find(r => ctx.trade.participants[r] === pubkey);
    const signedByMe = !!role && choice.messages.some(m => hasValidSettlementSignatureForRole(m.payload.psbt, ctx.escrow, role, arbitrated ? "dispute" : "coop"));
    return { psbt, check: verifySettlementPsbt(psbt, ctx.expectation), signedByMe };
  }, [onchainSettlementContext]);

  const requestStalledOnchainPayout = useCallback(async (escrowId: string) => {
    const client = requireClient(), trade = client.getState(escrowId);
    const eligible = trade && stalledPayoutEligibility(trade, Math.floor(Date.now()/1000));
    if (!eligible?.ready || eligible.winner.pubkey !== await client.getPubkey()) throw new Error("The arbiter can be asked 24 hours after approval if the other signer is still absent.");
    const ctx = await onchainSettlementContext(escrowId, "dispute", eligible.choice.destination);
    const psbt = buildSettlementPsbt({escrow:ctx.escrow,utxos:ctx.utxos,destination:ctx.destination,feeSats:ctx.feeSats,leaf:"dispute",fundingHeight:ctx.fundingHeight,tipHeight:ctx.tipHeight});
    const check = verifySettlementPsbt(psbt,ctx.expectation);
    if (!check.ok) throw new Error(check.failures.join("; "));
    await client.requestStalledSettlement(escrowId, eligible.choice.proposal.raw.id,
      {type:"escrow:settlement",psbt,leaf:"arbiter",role:eligible.winner.role,payoutAddress:ctx.destination});
  }, [onchainSettlementContext]);

  const settlementPrepareInFlight = useRef(new Map<string, Promise<{ psbt: string; check: SettlementCheck; signedByMe: boolean }>>());
  const prepareOnchainSettlement = useCallback((escrowId: string, payoutAddress?: string) => {
    const pending = settlementPrepareInFlight.current.get(escrowId);
    if (pending) return pending;
    const work = (async () => {
      const client = requireClient();
      const initial = client.getState(escrowId);
      if (!initial || settlementWinner(initial)?.pubkey !== await client.getPubkey()) throw new Error("Only the winner can choose where the sats go.");
      const arbitrated = !!(initial.settlementStalled || initial.resolvedMajority?.includes(Role.ARBITER));
      // An explicit fallback click is distinct from reusing an existing direct address.
      const terms = initial.lock.onchain;
      if (!terms) throw new Error("This trade has no on-chain lock terms.");
      const winner = settlementWinner(initial)!;
      const fallback = btcSigner.p2tr(hexToBytes(winner.role === Role.BUYER ? terms.buyerXonly : terms.sellerXonly), undefined, ESCROW_NETWORK).address!;
      const destination = payoutAddress?.trim() || fallback;
      assertWinnerMayChoose(initial, await client.getPubkey(), destination);
      const ctx = await onchainSettlementContext(escrowId, arbitrated ? "dispute" : "coop", destination);
      const current = client.getState(escrowId)!;
      assertWinnerMayChoose(current, await client.getPubkey(), destination);
      const choice = winnerSettlementChoice(current);
      if (choice?.destination === destination) return checkOnchainSettlement(escrowId);
      const psbt = buildSettlementPsbt({ escrow: ctx.escrow, utxos: ctx.utxos, destination,
        feeSats: ctx.feeSats, leaf: arbitrated ? "dispute" : "coop",
        fundingHeight: ctx.fundingHeight, tipHeight: ctx.tipHeight });
      const check = verifySettlementPsbt(psbt, ctx.expectation);
      if (!check.ok) throw new Error(check.failures.join("; "));
      await client.sendSettlement(escrowId, { psbt, leaf: arbitrated ? "arbiter" : "coop", role: winner.role, payoutAddress: destination });
      return { psbt, check, signedByMe: false };
    })();
    settlementPrepareInFlight.current.set(escrowId, work);
    void work.finally(() => settlementPrepareInFlight.current.delete(escrowId)).catch(() => {});
    return work;
  }, [onchainSettlementContext, checkOnchainSettlement]);

  const finalizeOnchainSettlement = useCallback(async (escrowId: string) => {
    // Recovery must run before UTXO discovery: after a successful broadcast the
    // address/utxo endpoint is empty, which is exactly the crash window S7c
    // needs to heal. Recompute the lock address, then probe its committed
    // funding outpoint directly.
    const recoveryClient = requireClient();
    const recoveryTrade = recoveryClient.getState(escrowId);
    const recoveryTerms = recoveryTrade?.lock.onchain;
    if (!recoveryTrade || !recoveryTerms) throw new Error("This trade has no on-chain lock terms.");
    const recoveryEscrow = buildOnchainEscrow({
      buyerXonly: hexToBytes(recoveryTerms.buyerXonly),
      sellerXonly: hexToBytes(recoveryTerms.sellerXonly),
      arbiterXonly: hexToBytes(recoveryTerms.arbiterXonly),
      funder: recoveryTerms.funder,
      refundLockUntil: recoveryTerms.refundLockUntil,
      disputeCsvBlocks: recoveryTerms.disputeCsvBlocks,
      network: ESCROW_NETWORK,
    });
    if (recoveryEscrow.address !== recoveryTerms.address) {
      throw new Error("On-chain lock address failed local recomputation.");
    }
    const recoveryFetch = esploraFetcher(defaultEsploraBase(ESCROW_NETWORK), { network: ESCROW_NETWORK, timeoutMs: SETTLEMENT_EXPLORER_TIMEOUT_MS });
    const recoveryWinner = getWinner(recoveryTrade);
    const recoveryWinnerRole = recoveryWinner?.role === Role.BUYER || recoveryWinner?.role === Role.SELLER
      ? recoveryWinner.role
      : null;
    const arbitrated = !!(recoveryTrade.settlementStalled || recoveryTrade.resolvedMajority?.includes(Role.ARBITER));
    const recoveryProof = recoveryWinnerRole
      ? [...(recoveryTrade.settlements ?? [])].reverse().map(message => ({
          message,
          proof: arbitrated
            ? finalArbiterSettlementProof(message, recoveryTerms, recoveryWinnerRole, recoveryTrade.settlements, recoveryWinner?.pubkey)
            : finalCoopSettlementProof(message, recoveryTerms, recoveryWinnerRole, recoveryTrade.settlements, recoveryWinner?.pubkey),
        })).find(candidate => candidate.proof !== null)
      : undefined;
    const committedOutspend = await esploraOutspend(
      recoveryFetch, recoveryTerms.fundingTxid, recoveryTerms.fundingVout,
    );
    if (committedOutspend.spent) {
      if (!committedOutspend.txid) throw new Error("Esplora reported a spent escrow output without its transaction id.");
      if (!recoveryProof?.proof || recoveryProof.proof.txid !== committedOutspend.txid) {
        throw new Error("The committed escrow output was spent by a transaction that does not match the final settlement journal.");
      }
      const expectedOutspends = await Promise.all(recoveryProof.proof.inputs.map(input =>
        esploraOutspend(recoveryFetch, input.txid, input.index),
      ));
      if (!adoptedExpectedSettlementTxid(recoveryProof.proof.txid, expectedOutspends)) {
        throw new Error("The final settlement did not coherently sweep every journaled escrow input.");
      }
      if (recoveryTrade.status === EscrowStatus.APPROVED) {
        await recoveryClient.completeOnchain(escrowId, recoveryProof.message.raw.id);
      }
      return { status: "adopted" as const, txid: committedOutspend.txid };
    }

    const ctx = await onchainSettlementContext(escrowId, arbitrated ? "dispute" : "coop");
    const readOutspends = () => Promise.all(
      ctx.utxos.map(utxo => esploraOutspend(ctx.fetchJson, utxo.txid, utxo.index)),
    );
    const adoptObservedSpend = async (expectedTxid?: string, proofEventId?: string) => {
      const outspends = await readOutspends();
      const txid = adoptedSettlementTxid(outspends);
      if (!txid && outspends.some(out => out.spent)) {
        throw new Error("Escrow outputs show a partial or conflicting spend; settlement completion is refused.");
      }
      if (!txid) return null;
      if (!expectedTxid || !proofEventId || !adoptedExpectedSettlementTxid(expectedTxid, outspends)) {
        throw new Error("Observed escrow spend does not match the final settlement transaction.");
      }
      if (ctx.trade.status === EscrowStatus.APPROVED) {
        await ctx.client.completeOnchain(escrowId, proofEventId);
      }
      return txid;
    };

    const currentProof = recoveryProof?.proof ?? null;
    const adopted = await adoptObservedSpend(currentProof?.txid, recoveryProof?.message.raw.id);
    if (adopted) return { status: "adopted" as const, txid: adopted };

    const choice = winnerSettlementChoice(ctx.trade);
    if (!choice) return { status: "waiting" as const };
    const finalizable = arbitrated
      ? finalizableArbiterSettlement(choice.messages, ctx.expectation, ctx.escrow, recoveryWinnerRole!)
      : finalizableCoopSettlement(choice.messages, ctx.expectation);
    if (!finalizable) return { status: "waiting" as const };
    const pubkey = await ctx.client.getPubkey();
    const role = Object.values(Role).find(r => ctx.trade.participants[r] === pubkey);
    const eligible = arbitrated
      ? role === Role.ARBITER || role === recoveryWinnerRole
      : role === Role.BUYER || role === Role.SELLER;
    if (!eligible || !role) {
      throw new Error(arbitrated
        ? "Only the resolved winner or assigned arbiter can finalize arbitration settlement."
        : "Only buyer or seller can finalize cooperative settlement.");
    }
    const finalId = settlementUnsignedId(finalizable.psbt);
    let proofEventId = recoveryProof?.proof?.txid === finalId
      ? recoveryProof.message.raw.id
      : null;
    if (!proofEventId) {
      const publishedProof = await ctx.client.sendSettlement(escrowId, {
        psbt: finalizable.psbt, leaf: arbitrated ? "arbiter" : "coop", role, final: true,
      });
      proofEventId = publishedProof.raw.id;
    }
    let txid: string;
    try {
      txid = await esploraBroadcast(ctx.base, finalizable.rawTx);
    } catch (error) {
      const recovered = await adoptObservedSpend(finalId, proofEventId);
      if (!recovered) throw error;
      return { status: "adopted" as const, txid: recovered };
    }
    await ctx.client.completeOnchain(escrowId, proofEventId);
    return { status: "broadcast" as const, txid };
  }, [onchainSettlementContext]);

  const signOnchainSettlement = useCallback(async (escrowId: string) => {
    const initial = requireClient().getState(escrowId);
    const arbitrated = !!(initial?.settlementStalled || initial?.resolvedMajority?.includes(Role.ARBITER));
    // Re-fetch the tip and re-run disputeWindow immediately before signing.
    // A checklist rendered earlier is never authority for a CSV spend.
    const ctx = await onchainSettlementContext(escrowId, arbitrated ? "dispute" : "coop");
    const prepared = await checkOnchainSettlement(escrowId);
    if (!prepared.check.ok) {
      throw new Error(`Settlement verification failed: ${prepared.check.failures.join("; ")}`);
    }
    const pubkey = await ctx.client.getPubkey();
    const role = Object.values(Role).find(r => ctx.trade.participants[r] === pubkey);
    const winner = getWinner(ctx.trade);
    const eligible = arbitrated
      ? role === Role.ARBITER || role === winner?.role
      : role === Role.BUYER || role === Role.SELLER;
    if (!eligible || !role) {
      throw new Error(arbitrated
        ? "Only the resolved winner or assigned arbiter can sign arbitration settlement."
        : "Only buyer or seller can sign cooperative settlement.");
    }
    if (prepared.signedByMe) {
      throw new Error("You already signed this settlement. Waiting for the other signer.");
    }
    let key = await myEscrowKey(escrowId);
    if (role === Role.ARBITER && !signingKeyMatchesRole(key.xonly, role, ctx.trade.lock.onchain!)) {
      const words = await readSeed(ctx.client, signerRef.current!);
      key = deriveCommittedBondKey(Array.isArray(words) ? words.join(" ") : String(words),
        ctx.trade.lock.onchain!.arbiterXonly, listCommitmentBonds(), ESCROW_NETWORK);
    }
    if (!signingKeyMatchesRole(key.xonly, role, ctx.trade.lock.onchain!)) {
      throw new Error("This device's derived escrow key does not match the key committed for your role.");
    }
    if (winnerSettlementChoice(ctx.client.getState(escrowId)!)?.id !== settlementUnsignedId(prepared.psbt)) {
      throw new Error("The winner changed the payout. Review the new destination before signing.");
    }
    const signedPsbt = coSignSettlement(prepared.psbt, key.priv);
    // Verify the exact revision again after signing; signatures must not be
    // allowed to smuggle a different transaction through the UI gate.
    const check = verifySettlementPsbt(signedPsbt, ctx.expectation);
    if (!check.ok) throw new Error(`Signed settlement failed verification: ${check.failures.join("; ")}`);
    await ctx.client.sendSettlement(escrowId, { psbt: signedPsbt, leaf: arbitrated ? "arbiter" : "coop", role });
    await finalizeOnchainSettlement(escrowId);
    return { psbt: signedPsbt, check };
  }, [finalizeOnchainSettlement, myEscrowKey, onchainSettlementContext, checkOnchainSettlement]);

  atomicReleaseRef.current = async (escrowId, requestedAddress) => {
    const client = requireClient(), trade = client.getState(escrowId);
    if (!trade?.lock.onchain) throw new Error("No committed on-chain deposit.");
    const winner = settlementWinner(trade), pubkey = await client.getPubkey();
    const role = Object.values(Role).find(r => trade.participants[r] === pubkey);
    if (!winner || !role || role === Role.ARBITER) throw new Error("Only a trade participant can confirm.");
    const ctx = await onchainSettlementContext(escrowId, "coop", requestedAddress);
    if (role === winner.role) {
      const existing = winnerSettlementChoice(trade);
      if (existing?.locked && existing.destination !== ctx.destination) throw new Error("The signed destination cannot change.");
      const psbt = existing?.destination === ctx.destination ? existing.proposal.payload.psbt
        : buildSettlementPsbt({ escrow: ctx.escrow, utxos: ctx.utxos, destination: ctx.destination, feeSats: ctx.feeSats });
      const check = verifySettlementPsbt(psbt, ctx.expectation);
      if (!check.ok) throw new Error(check.failures.join("; "));
      return { type: "escrow:settlement", psbt, leaf: "coop", role, payoutAddress: ctx.destination };
    }
    const choice = winnerSettlementChoice(client.getState(escrowId)!);
    if (!choice) throw new Error("The recipient must choose where the sats go before you confirm.");
    const check = verifySettlementPsbt(choice.proposal.payload.psbt, ctx.expectation);
    if (!check.ok) throw new Error(check.failures.join("; "));
    const key = await myEscrowKey(escrowId);
    if (!signingKeyMatchesRole(key.xonly, role, trade.lock.onchain)) throw new Error("This device cannot sign for the committed escrow key.");
    const psbt = coSignSettlement(choice.proposal.payload.psbt, key.priv);
    if (winnerSettlementChoice(client.getState(escrowId)!)?.id !== choice.id) throw new Error("The destination changed. Check it again before confirming.");
    return { type: "escrow:settlement", psbt, leaf: "coop", role };
  };

  const autoPayoutInFlight = useRef(new Set<string>());
  const autoPayoutAttempted = useRef(new Set<string>());
  useEffect(() => {
    if (!state.pubkey) return;
    for (const trade of state.escrows.values()) {
      if (trade.status !== EscrowStatus.APPROVED || getWinner(trade)?.pubkey !== state.pubkey || !trade.lock.onchain) continue;
      const choice = winnerSettlementChoice(trade);
      if (!choice?.locked) continue;
      const attempt = `${trade.id}:${choice.id}`;
      if (autoPayoutInFlight.current.has(trade.id) || autoPayoutAttempted.current.has(attempt)) continue;
      autoPayoutAttempted.current.add(attempt); autoPayoutInFlight.current.add(trade.id);
      void checkOnchainSettlement(trade.id).then(async prepared => { if (prepared.signedByMe) await finalizeOnchainSettlement(trade.id); else await signOnchainSettlement(trade.id); }).catch(error => {
        console.warn("[chama] Automatic payout needs a retry:", error);
      }).finally(() => autoPayoutInFlight.current.delete(trade.id));
    }
  }, [state.escrows, state.pubkey, signOnchainSettlement, checkOnchainSettlement, finalizeOnchainSettlement]);

  const fetchPublicConduct = useCallback(async (pubkey: string): Promise<PublicConductRecord> => {
    const client = requireClient();
    const kinds = Object.values(EscrowEventKind).filter(v=>typeof v === "number") as number[];
    const {trades, complete} = await readPublicConductTrades(pubkey, kinds, filter => client.queryPublicConduct(filter), trade => {
      const network = trade.lock.onchain!.network === "mainnet" ? btcSigner.NETWORK : PUBLIC_SIGNET;
      return readConductSpend(trade,esploraFetcher(defaultEsploraBase(network),{network}));
    });
    const record = publicConductRecord(pubkey,trades,complete);
    const bondProofs: BondConductProof[] = [];
    let bondsKnown = false;
    try {
      const read = await client.queryPublicConduct({kinds:[ARBITER_BOND_ANNOUNCEMENT_KIND],authors:[pubkey],limit:500});
      bondsKnown = read.complete && read.events.length<500;
      for (const announcement of selectLatestAnnouncements(read.events)) {
        if (announcement.npub !== pubkey) continue;
        const network = announcement.network === "mainnet" ? BOND_NETWORK : PUBLIC_SIGNET;
        const fetchJson = esploraFetcher(defaultEsploraBase(network),{network});
        const tipHeight = await esploraTipHeight(fetchJson);
        const bond = await verifyBondAnnouncement(announcement,{network,fetchJson,tipHeight});
        if (!bond) { bondsKnown=false; continue; }
        const tx = bond.fundingTxid ? await fetchJson(`/tx/${bond.fundingTxid}`) : null;
        const blocks = await fetchJson('/blocks');
        bondProofs.push({bond,fundedAtTime:Number.isSafeInteger(tx?.status?.block_time)?tx.status.block_time:null,
          tipTime:Array.isArray(blocks) && Number.isSafeInteger(blocks[0]?.timestamp)?blocks[0].timestamp:null});
      }
    } catch { bondsKnown=false; }
    const tipTime = bondProofs.reduce<number|null>((latest,p)=>p.tipTime!==null && (latest===null || p.tipTime>latest) ? p.tipTime : latest, null);
    return {...record,standing:conductStanding(pubkey,record,bondProofs,bondsKnown,tipTime)};
  }, []);

  const scanMyOnchainPayouts = useCallback(async () => {
    const current = stateRef.current;
    const pubkey = current?.pubkey;
    if (!pubkey) throw new Error("Reconnect to check your on-chain balance.");
    const candidates = payoutCandidatesFor([...(current?.escrows.values() ?? [])], pubkey);
    const payouts = await Promise.all(candidates.map(candidate => {
      const fetchJson = esploraFetcher(defaultEsploraBase(candidate.network), { network: candidate.network });
      return scanOnchainPayout(candidate, fetchJson, true);
    }));
    return { payouts, balanceSats: aggregateOnchainPayoutBalance(payouts) };
  }, []);

  const readHeldLeftovers = useCallback(async () => {
    const pubkey = stateRef.current?.pubkey;
    return readHeldLeftoversFrom({
      claims: listPendingRedemptionsStrict,
      fediFundings: listPendingFundingsStrict,
      inFedi: hasFediInternalReceiveEcash(),
      bonds: listCommitmentBondsStrict,
      payoutCandidates: () => {
        if (!pubkey) throw new Error("Reconnect to check your on-chain payouts.");
        return payoutCandidatesFor([...(stateRef.current?.escrows.values() ?? [])], pubkey);
      },
      scanPayout: candidate => scanOnchainPayout(candidate,
        esploraFetcher(defaultEsploraBase(candidate.network), { network: candidate.network }), true),
    });
  }, []);

  const sweepOnchainPayout = useCallback(async (escrowId: string, destination: string) => {
    const current = stateRef.current;
    const pubkey = current?.pubkey;
    const trade = current?.escrows.get(escrowId);
    const client = requireClient();
    const signer = signerRef.current;
    if (!pubkey || !trade || !signer) throw new Error("Reconnect to recover this on-chain payout.");
    const words = await readSeed(client, signer);
    const mnemonic = Array.isArray(words) ? words.join(" ") : String(words);
    const network = trade.lock.onchain?.network === "mainnet" ? (btcSigner.NETWORK as typeof ESCROW_NETWORK) : ESCROW_NETWORK;
    const base = defaultEsploraBase(network);
    const fetchJson = esploraFetcher(base, { network });
    const liveRate = await esploraRequiredFeeRate(fetchJson);
    const candidate = payoutCandidateFor(trade, pubkey);
    if (!candidate) throw new Error("This identity has no payout key for the trade.");
    const pendingPayout = await scanOnchainPayout(candidate, fetchJson, true);
    const feeRate = capSettlementFeeRate(pendingPayout.hasUnconfirmed ? liveRate * 3n : liveRate);
    const built = await buildOnchainPayoutSweep({
      state: trade, viewerPubkey: pubkey, mnemonic, destination,
      fetchJson, feeRateSatsPerVb: feeRate, includeUnconfirmed: true,
    });
    const txid = await esploraBroadcast(base, built.rawTx);
    // Tranche progression requires local proof that the winner received this
    // slice. A successful sweep spends the confirmed, seed-controlled winner
    // output and is the on-chain analogue of observed ecash wallet growth.
    // Record it only after broadcast accepts the signed transaction.
    recordClaimCredit(escrowId, trade.amountMsats);
    return { txid, sentSats: built.sendSats, feeSats: built.feeSats };
  }, []);

  // ── Tranching: publish the next slice, but only if it is safe to ──────────
  // The gate (escrow-engine/tranche.ts) is re-evaluated HERE, not trusted from
  // the UI: a stale render, a mis-wired prop, or a user tapping twice must not
  // be able to start the next tranche while the previous one is live or
  // unproven. The UI's copy of the gate is for showing; this one is for doing.
  /** The plan's whole fiat price. Slice 0 carries its own share, so scale it
   *  back up by the plan's slice count rather than trusting any single slice. */
  const planTotalFiat = (tranches: readonly EscrowState[], prior: EscrowState): number | undefined => {
    const first = tranches.find((s) => s.tranche?.index === 0) ?? prior;
    if (typeof first.fiatAmount !== "number" || !first.tranche) return undefined;
    return Number((first.fiatAmount * first.tranche.total).toFixed(2));
  };

  const startNextTranche = useCallback(async (fromEscrowId: string) => {
    if (!TRADE_SLICING_ENABLED) {
      throw new Error("Trade slicing is paused in this build.");
    }
    const client = requireClient();
    const prior = client.getState(fromEscrowId);
    if (!prior?.tranche) throw new Error("This trade isn't part of a tranche plan.");

    const all = [...client.getAllStates().values()];
    const gate = trancheGate({
      planId: prior.tranche.planId,
      total: prior.tranche.total,
      states: all,
      creditObserved: defaultCreditObserver(),
    });
    if (!gate.canProceed || gate.nextIndex === null) {
      throw new Error(
        gate.stopped
          ? "This plan stopped — the last slice didn't settle. Check it before sending anything else."
          : "The current slice is still in flight. Wait for it to settle before starting the next one.",
      );
    }

    const priorTranches = tranchesForPlan(prior.tranche.planId, all);
    const params = buildNextTrancheParams(
      prior, gate.nextIndex, priorTranches,
      (s) => buildRenewCreateParams(s) as unknown as Record<string, unknown>,
      // The PLAN's fiat, recovered from slice 0 — a later slice's own fiat
      // would be re-divided on every hop until it disappeared.
      planTotalFiat(priorTranches, prior),
    );
    if (!params) throw new Error("Couldn't build the next slice of this plan.");
    return createEscrow(params as Parameters<EscrowClient["createEscrow"]>[0]);
  }, [createEscrow]);

  const startEcashSlicePlan = useCallback(async (parentId: string) => {
    if (!TRADE_SLICING_ENABLED) {
      throw new Error("Trade slicing is paused in this build.");
    }
    const client = requireClient();
    const parent = client.getState(parentId) ?? await client.loadEscrow(parentId);
    if (!parent) throw new Error("Slice-plan parent not found.");
    if (parent.escrowMode !== "ecash" || (parent.sliceCount ?? 1) < 2) {
      throw new Error("This trade is not configured for ecash slicing.");
    }
    return client.startTranchePlan(
      parentId,
      MAX_SLICE_EXPOSURE_MSATS,
      isTestnetMode() ? "signet" : "mainnet",
    );
  }, []);

  // ── A3: edit a listing = replace it ───────────────────────────────────────
  // Publish the new terms, then retire + cancel the old. Create-then-cancel is
  // deliberate: a failed CANCEL leaves a duplicate the seller can delete (and
  // which lapses on its own within ~24h, since it is retired locally and will
  // never auto-renew), whereas a failed CREATE after a successful CANCEL would
  // leave them with no storefront at all.
  const editListing = useCallback(async (escrowId: string, edits: ListingEdits) => {
    const client = requireClient();
    const state = client.getState(escrowId);
    if (!state) throw new Error("Listing not found — reload it first.");
    const userPubkey = stateRef.current?.pubkey ?? null;
    const nowSec = Math.floor(Date.now() / 1000);

    const check = canEditListing(state, userPubkey, nowSec);
    if (!check.ok) {
      throw new Error(
        check.reason === "buyer-holding"
          ? "A buyer is holding this offer right now. Wait a few minutes for their hold to lapse, then edit."
          : check.reason === "already-funded"
            ? "This trade is already funded — its terms are what the buyer locked to and can't change."
            : check.reason === "not-owner"
              ? "Only the seller can edit this listing."
              : "This can't be edited — only your own live, unfunded listings.",
      );
    }
    if (!editsAreMeaningful(state, edits)) {
      throw new Error("Nothing changed.");
    }

    const params = buildEditCreateParams(state, edits);
    const created = await createEscrow(params as Parameters<EscrowClient["createEscrow"]>[0]);

    // Retirement follows a published cancellation; failed deletion stays visible.
    let oldCancelled = false;
    try {
      await client.cancel(escrowId, "seller_edited_listing");
      retireListing(escrowId);
      oldCancelled = true;
    } catch (e) {
      console.warn("[chama] edit: the replacement published but cancelling the old listing failed:", e);
    }
    return { ...created, oldCancelled };
  }, [createEscrow]);

  // ── Store permanence (#49) Tier 1: renew a lapsed-unfunded listing ─────────
  // Re-publish an IDENTICAL CREATE (fresh 24h window) for a listing that lapsed
  // WITHOUT ever being funded. Only the seller's own listing, only when it was
  // never LOCKED (canRenewListing gates all of this). Moves no sats — it's just
  // re-listing a browse offer (Option B: renewal re-publishes, never transfers).
  // Reuses `createEscrow` so fed tags, the expiry override, and the saved
  // pointer all apply exactly as a fresh publish — the renewed store keeps the
  // same short trade timeout (permanence via renewal, never via longer locks).
  const renewListing = useCallback(async (escrowId: string) => {
    const client = requireClient();
    const state = client.getState(escrowId);
    if (!state) throw new Error("Listing not found — reload it first.");
    const userPubkey = stateRef.current?.pubkey ?? null;
    // A2: the MANUAL path, so it must not consult the bond — an unbonded
    // storefront has always been allowed to re-list by hand, and that is the
    // entire point of the unbonded tier.
    if (!canManuallyRenewListing(state, userPubkey, Math.floor(Date.now() / 1000))) {
      throw new Error("This listing can't be renewed — only your own lapsed, unfunded listings.");
    }
    const params = buildRenewCreateParams(state);
    return createEscrow(params as Parameters<EscrowClient["createEscrow"]>[0]);
  }, [createEscrow]);

  // Monthly CBP recurrence: re-publish an identical CREATE for the caller's OWN
  // bill-pay listing on the ~monthly cadence. Reuses buildRenewCreateParams (so
  // the re-post inherits the listing's community = the owner's HOME, never fans
  // out) but — unlike renewListing — does NOT require the prior instance to be
  // unfunded: a monthly bill that WAS paid last month must still re-post this
  // month. Bill-pay only; NO bond gate (CBP is self-limiting). Moves no sats.
  const repostRecurringCbp = useCallback(async (escrowId: string) => {
    const client = requireClient();
    const state = client.getState(escrowId);
    if (!state) throw new Error("Listing not found — reload it first.");
    if (state.category !== "bill-pay") {
      throw new Error("Recurrence only applies to Community Bill Pay listings.");
    }
    const userPubkey = stateRef.current?.pubkey ?? null;
    if (!isSellerOwnedListing(state, userPubkey)) {
      throw new Error("Only your own bill can be re-posted.");
    }
    const params = buildRenewCreateParams(state);
    return createEscrow(params as Parameters<EscrowClient["createEscrow"]>[0]);
  }, [createEscrow]);

  /** Forget a trade locally: drop its saved pointer and hide it from the
   *  in-memory list. For unrecoverable "ghost" trades the user wants out of
   *  their view. Non-custodial-safe — money lives in 2-of-3 escrow regardless,
   *  and the trade can always be re-loaded by ID, which re-saves the pointer. */
  const forgetEscrow = useCallback((escrowId: string) => {
    const pk = stateRef.current?.pubkey ?? null;
    removeEscrowId(escrowId, pk);
    // Persistently deny-list it so the Browse feed can't re-add it on the next
    // restart; updateEscrow honors this (via the in-memory ref). Cleared when
    // the user loads it by ID.
    addForgottenEscrowId(escrowId, pk);
    forgottenIdsRef.current.add(escrowId);
    // Forgetting a ghost also drops it from the durable history index — the
    // user explicitly doesn't want it back (loading by ID re-indexes it).
    try { removeTradeFromIndex(escrowId); } catch {}
    // Stop watching it too, so a late relay event can't silently re-add a
    // ghost the user just dismissed. Re-loading by ID re-subscribes.
    clientRef.current?.unwatchEscrow(escrowId);
    setState(prev => {
      if (!prev.escrows.has(escrowId)) return prev;
      const next = new Map(prev.escrows);
      next.delete(escrowId);
      return { ...prev, escrows: next };
    });
  }, []);

  const fetchNostrProfiles = useCallback(async (pubkeys: string[]): Promise<NostrProfileNameMap> => {
    const client = clientRef.current;
    if (!client) return {};

    const authors = Array.from(new Set(
      pubkeys
        .map(pk => pk.trim().toLowerCase())
        .filter(pk => /^[0-9a-f]{64}$/.test(pk)),
    ));
    if (authors.length === 0) return {};

    const events = await client.queryOnce(
      { kinds: [0], authors, limit: Math.max(1, authors.length * 2) },
      3_000,
    );

    const profiles: NostrProfileNameMap = {};
    const seenAuthors = new Set<string>();
    const newestFirst = [...events].sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
    for (const event of newestFirst) {
      const author = event.pubkey?.toLowerCase();
      if (!author || seenAuthors.has(author)) continue;
      seenAuthors.add(author);
      try {
        const avatar = parseAvatar(JSON.parse(event.content).chama_avatar);
        if (avatar) saveAvatar(author, avatar);
      } catch { /* malformed profile */ }
      const name = extractNostrProfileName(event.content ?? "");
      if (name) profiles[author] = name;
    }

    return profiles;
  }, []);

  /** Publish the user's chosen name as their Nostr profile (kind 0), so a
   *  rename follows the KEY to every device and every client instead of
   *  living in one browser. Merges into any existing kind-0 first: that event
   *  is a whole replaceable document, so publishing a bare name would wipe a
   *  picture/about/lud16 set elsewhere. Throws when the relays refuse, so the
   *  caller can say "saved here, not published yet" honestly. */
  const publishProfileName = useCallback(async (name: string): Promise<void> => {
    refuseSandboxProfilePublish();
    const client = requireClient();
    const signer = signerRef.current;
    const pubkey = stateRef.current?.pubkey;
    if (!signer || !pubkey) throw new Error("Not connected");
    let existing: string | null = null;
    try {
      const events = await client.queryOnce({ kinds: [0], authors: [pubkey.toLowerCase()], limit: 4 }, 3_000);
      const newest = [...events].sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))[0];
      existing = newest?.content ?? null;
    } catch {
      // Couldn't read the old profile. Publishing now could clobber fields we
      // never saw, so refuse rather than quietly shrink someone's profile.
      throw new Error("Couldn't read your current profile — try again in a moment");
    }
    const signed = await signer.signEvent({
      kind: 0,
      created_at: Math.floor(Date.now() / 1000),
      tags: [],
      content: mergeProfileNameContent(existing, name),
    } as any);
    await client.publishRaw(signed);
  }, []);

  const publishProfileAvatar = useCallback(async (avatar: Avatar): Promise<void> => {
    const safe = parseAvatar(avatar);
    const client = requireClient();
    const signer = signerRef.current;
    const pubkey = stateRef.current?.pubkey;
    if (!safe || !signer || !pubkey) throw new Error("Invalid avatar or disconnected");
    if (isSimModeOn()) { saveAvatar(pubkey, safe); refuseSandboxProfilePublish(); }
    const events = await client.queryOnce({ kinds: [0], authors: [pubkey], limit: 4 }, 3000);
    const newest = [...events].sort((a,b) => b.created_at - a.created_at)[0];
    const content = newest ? JSON.parse(newest.content) : {};
    if (!content || typeof content !== "object" || Array.isArray(content)) throw new Error("Invalid profile");
    saveAvatar(pubkey, safe);
    const signed = await signer.signEvent({kind:0, created_at:Math.floor(Date.now()/1000), tags:[],
      content:JSON.stringify({...content, picture:safe.animated, chama_avatar:safe})} as any);
    await client.publishRaw(signed);
  }, []);

  // ── Fedimint actions ────────────────────────────────────────────────────

  const refreshBalance = useCallback(async () => {
    const fedimint = fedimintRef.current;
    if (!fedimint || !fedimint.isJoined()) return;
    await refreshBalanceInto(fedimint, updateFedimint);
  }, [updateFedimint]);

  const readBalance = useCallback(async (): Promise<number> => {
    const fedimint = fedimintRef.current;
    if (!fedimint || !fedimint.isJoined()) {
      return stateRef.current?.fedimint.balanceMsats ?? 0;
    }
    let balanceMsats: number;
    try {
      balanceMsats = await fedimint.getBalance();
    } catch (e) {
      updateFedimint({ balanceReadFailed: true });
      throw e;
    }
    updateFedimint({ balanceMsats });
    return balanceMsats;
  }, [updateFedimint]);

  // Keep the ref in sync so lock/claim actions can call it without
  // recreating their callbacks.
  refreshBalanceRef.current = refreshBalance;

  const markFedimintWalletNotReady = useCallback((message = FEDIMINT_WALLET_NOT_READY) => {
    const at = Date.now();
    healthRef.current = { ok: false, at };
    updateFedimint({
      initialized: false,
      joined: false,
      busy: false,
      error: message,
      lastHealthOk: false,
      lastHealthAt: at,
      bootProbeState: "failed",
    });
  }, [updateFedimint]);

  // H4: moving between federations parks the open wallet instead of wiping
  // it, but a live funding or claim still runs against the open wallet, so a
  // move waits for it to finish.
  const assertNoMoneyFlowForFederationMove = useCallback(() => {
    if (fundingInProgressRef.current?.aborted === false || claimPayoutInProgressRef.current) {
      const err = new Error(
        "A payment is still in progress, so Chama won't switch communities yet. Try again when it finishes.",
      );
      (err as Error & { code?: string }).code = "SWITCH_REFUSED_MONEY_FLOW_IN_PROGRESS";
      throw err;
    }
  }, []);

  const initFedimint = useCallback(async (
    inviteCode?: string,
    options?: { force?: boolean; persistCustom?: boolean; allowRecovery?: boolean },
  ) => {
    if (!clientRef.current || !signerRef.current) {
      // Tag so the auto-init re-arm and the UI can distinguish a transient
      // handshake/session-restore window (retry) from a true signed-out state.
      const err: any = new Error("Connect to relays before initializing Fedimint");
      err.code = !clientRef.current
        ? (stateRef.current?.loading ? "RELAYS_CONNECTING" : "NOT_CONNECTED")
        : "SIGNER_NOT_READY";
      throw err;
    }

    const force = options?.force === true;
    const persistCustom = options?.persistCustom !== false;
    const allowRecoveryOnJoin = options?.allowRecovery === true;

    updateFedimint({ busy: true, error: null });

    try {
      // PR 2: resolve via the community-aware path. Precedence is
      // explicit arg > custom stored invite > community.federationInvite
      // > BLF default.
      const userCommunity = getUserCommunitySlug();
      const explicitInvite = inviteCode?.trim() || "";
      const communityInvite = getCommunityBySlug(userCommunity)?.federationInvite ?? null;
      const desiredInvite = explicitInvite
        || resolveFederationForCommunity(userCommunity);
      const previousActiveInvite = getActiveInvite();

      // Browser wallets are deliberately device-local. Chama is an escrow
      // client, not a balance wallet: after a trade, users claim out through
      // Lightning/on-chain/ecash instead of depending on a restorable Chama
      // balance. Reusing a Nostr-backed mnemonic in a missing/fresh OPFS file
      // forced every returning npub through Fedimint recovery merely to sign
      // in; that recovery does not restore bearer ecash and proved unreliable
      // on mobile browsers. A fresh browser DB now generates its own seed,
      // while an intact DB simply reopens its persisted seed and client state.
      // This also avoids deterministic mint-nonce reuse without pretending a
      // Nostr identity backup is a wallet backup.
      // In testnet/sim mode the mock wallets ignore the mnemonic, so we skip
      // the Nostr round-trip.
      const skipMnemonic = isTestnetMode() || isSimModeOn();
      // Native/remote-bridge mode holds its OWN seed in the bridge's own database
      // and DISCARDS any mnemonic we pass (the wallet factory ignores it), so the
      // Nostr kind-30078 seed round-trip is dead weight there. Worse: on a degraded
      // mobile relay pool (the APK's on-device bridge competes for network) its
      // false-empty result trips the scary "couldn't reach your seed" fund-safety
      // refusal for a seed the bridge never uses. Skip the fetch in bridge mode too
      // (result unused) — but DO NOT fold this into skipMnemonic, which also drives
      // storageScope below; keep storage scoping exactly as it was.
      // A browser remote bridge is optional. Recover the browser wallet seed in
      // parallel so a revoked/stale bridge token can fall back immediately.
      // Packaged native shells remain bridge-only and continue skipping this.
      const browserRemoteBridge = isBrowserRemoteBridgeMode();
      const browserUsesDeviceLocalWallet = !isNativeBridgeModeOn() && !browserRemoteBridge;
      const skipSeedFetch = skipMnemonic
        || browserUsesDeviceLocalWallet
        || (isNativeBridgeModeOn() && !browserRemoteBridge);
      // Only a wallet that will actually read/publish its mnemonic needs a
      // Nostr relay before construction. Device-local browser wallets stopped
      // doing that in v6.1, but the old unconditional relay gate remained and
      // could add a pointless five seconds to every mobile startup.
      if (!skipSeedFetch) {
        const client = clientRef.current!;
        let waited = 0;
        while (waited < 5000) {
          const connectedCount = client.getConnectedRelayCount();
          if (connectedCount >= 1) break;
          await new Promise(r => setTimeout(r, 250));
          waited += 250;
        }
        if (client.getConnectedRelayCount() === 0) {
          const err = new Error(
            "Nostr relays are still connecting. Your account is signed in; Chama will retry the wallet connection.",
          ) as Error & { code?: string };
          err.code = "RELAYS_CONNECTING";
          throw err;
        }
      }
      // Browser only: start loading the large Fedimint core/transport chunks
      // before wallet construction. Remote-bridge fallback may recover its
      // legacy Nostr-backed browser seed in parallel.
      const runtimeWarmup = !skipMnemonic && (!isNativeBridgeModeOn() || browserRemoteBridge)
        ? preloadRealWalletRuntime()
        : Promise.resolve(null);
      // ⚠ v5.2.1 REGRESSION GUARD. In browser-remote-bridge mode the bridge
      // holds its own seed and never uses this one — the fetch exists ONLY to
      // arm the revoked-token fallback in FedimintClient.init. v5.2.1 removed
      // this round-trip from bridge mode precisely because an empty relay read
      // sets the published marker and the fund-safety guard then throws
      // "couldn't reach your seed" for a seed the wallet never touches. Keep
      // that fix intact: a failed read costs the FALLBACK, never the session.
      // The fallback refuses to build a wallet without a seed (see init), so
      // degrading to undefined here is safe — it can only withhold recovery,
      // never invent a wallet under a seed that was never published.
      const mnemonic = skipSeedFetch
        ? undefined
        : browserRemoteBridge
          ? await readSeed(clientRef.current!, signerRef.current!, true)
              .catch((seedErr) => {
                console.warn(
                  "[chama] Seed unavailable — remote-bridge fallback is disabled for this session:",
                  seedErr,
                );
                if (isSignerApprovalError(seedErr)) throw seedErr;
                return undefined;
              })
          : await readSeed(clientRef.current!, signerRef.current!, true);
      await runtimeWarmup;
      // Sim wallet keys its persisted state by npub so multiple
      // identities in the same browser don't share a sim balance.
      const activePubkey = await signerRef.current!.getPublicKey().catch(() => null);
      const forceRecoverOnJoin = !!mnemonic && !!activePubkey &&
        cachedSeedRequiresFederationRecovery(activePubkey);
      const simNpub = isSimModeOn()
        ? activePubkey
        : null;
      const bondedArbiter = listCommitmentBonds().some((bond) => bond.phase === "locked");
      // H4: every wallet keeps one database per federation, the way bonded
      // arbiters always have. Moving to another federation parks the old
      // wallet; it is never deleted to make room. Sim wallets hold no ecash.
      const preserveFederations = !isSimModeOn();
      const desiredFederationId = expectedFederationIdForInvite(desiredInvite)
        ?? (preserveFederations && activePubkey && !skipMnemonic
          // Every fed1 invite carries its federation id; read it locally.
          ? knownFederationIdForInvite(desiredInvite)
            ?? federationIdForRememberedInvite(activePubkey, desiredInvite)
            // Native shells route by federation inside the bridge; only a
            // browser wallet needs the id before it opens a file.
            ?? (isNativeBridgeModeOn() ? null : await federationIdForInvite(desiredInvite, fedimintRef.current))
          : null);
      const rememberedArbiterRoute = preserveFederations && activePubkey && desiredFederationId
        ? getArbiterFederationRoute(activePubkey, desiredFederationId)
        : null;
      // Browser wallets reopen the OPFS file assigned to this federation.
      // Native shells select their isolated database through the bridge, so
      // storageScope remains informational there.
      const browserScopePlan = !skipMnemonic && preserveFederations && activePubkey && !isNativeBridgeModeOn()
        ? planBrowserWalletScope(activePubkey, desiredFederationId)
        : null;
      if (browserScopePlan?.kind === "refuse") {
        // H4: without the federation's id no file can be proven to be its
        // wallet, and the first file may be another federation's. Refuse
        // before anything opens; the open wallet is closed (never wiped) so
        // it is not shown under this federation's trades.
        const existing = fedimintRef.current;
        if (existing) {
          assertNoMoneyFlowForFederationMove();
          try { await existing.cleanup(); } catch {}
          fedimintRef.current = null;
          bridgeRef.current = null;
          healthRef.current = { ok: null, at: null };
          openScopeRef.current = null;
          updateFedimint({ initialized: false, joined: false, federationId: null, balanceMsats: 0 });
        }
        const err = new Error(
          "Chama couldn't check which federation that invite belongs to, so it didn't open a wallet for it. Nothing was changed.",
        ) as Error & { code?: string };
        err.code = "RECONCILE_REFUSED_FEDERATION_UNREADABLE";
        throw err;
      }
      let storageScope = !skipMnemonic
        ? (browserScopePlan?.scope
          ?? (preserveFederations && activePubkey
            ? scopeForFederation(activePubkey, desiredFederationId)
            : rememberedArbiterRoute?.storageScope ?? activePubkey))
        : null;

      // Local field-verification route for an explicitly selected affected
      // identity. It never ships in production and never enables Lightning;
      // it only forces the same non-destructive recovery path while writing a
      // durable receipt that can be inspected without risking another payment.
      const diagnosticRecoveryRequested = (() => {
        try {
          return !!(import.meta as any).env?.DEV &&
            new URLSearchParams(window.location.search)
              .get("forceFedimintRecovery") === "1";
        } catch {
          return false;
        }
      })();
      if (
        diagnosticRecoveryRequested &&
        storageScope &&
        !skipMnemonic &&
        !isNativeBridgeModeOn()
      ) {
        armBrowserWalletRecoveryForDiagnostics(storageScope);
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete("forceFedimintRecovery");
        window.history.replaceState({}, "", cleanUrl.toString());
        const existing = fedimintRef.current;
        if (existing) {
          try { await existing.cleanup(); } catch {}
          fedimintRef.current = null;
          bridgeRef.current = null;
        }
      }

      const buildClient = () => new FedimintClient({
        onBalanceUpdate: (balance) => updateFedimint({ balanceMsats: balance }),
        onFederationJoined: (fedId) =>
          updateFedimint({ joined: true, federationId: fedId }),
        onError: (err, ctx) => {
          console.warn(`[chama] fedimint error (${ctx}):`, err);
          updateFedimint({ error: `${ctx}: ${err.message}` });
        },
      });

      // Reuse the in-memory client if init already ran this session;
      // otherwise create + init a fresh one against whatever the OPFS
      // currently holds.
      let fedimint = fedimintRef.current;
      if (fedimint && !fedimint.isInitialized()) {
        fedimintRef.current = null;
        bridgeRef.current = null;
        fedimint = null;
      }
      // H4: a browser client still open on another federation's file is
      // parked and closed first. It is never reused under this federation's
      // scope, where the drift logic below would mistake one file for another.
      if (
        fedimint && preserveFederations && !isNativeBridgeModeOn() && activePubkey
        && storageScope && openScopeRef.current && openScopeRef.current !== storageScope
      ) {
        assertNoMoneyFlowForFederationMove();
        const openFederationId = fedimint.isJoined() ? fedimint.getFederationId() : null;
        if (openFederationId) {
          const openInvite = parkedInviteFor(activePubkey, openFederationId, getActiveInvite());
          if (openInvite) {
            rememberRouteOrThrow(activePubkey, {
              federationId: openFederationId,
              inviteCode: openInvite,
              storageScope: openScopeRef.current,
              lastBalanceMsats: await fedimint.getBalance().catch(() => undefined),
            });
          } else {
            // Leaving it is not deleting it, but without a route it could not
            // be found again: only an empty wallet may be left like that.
            const openBalance = await fedimint.getBalance().catch(() => null);
            if (openBalance === null || openBalance > 0) {
              const err = new Error(
                "Chama couldn't keep your current wallet aside, so it didn't switch. Nothing was changed.",
              ) as Error & { code?: string };
              err.code = "SWITCH_REFUSED_CANNOT_PARK";
              throw err;
            }
          }
        }
        try { await fedimint.cleanup(); } catch {}
        fedimintRef.current = null;
        bridgeRef.current = null;
        healthRef.current = { ok: null, at: null };
        openScopeRef.current = null;
        clearActiveInvite();
        fedimint = null;
      }
      if (!fedimint) {
        fedimint = buildClient();
        await fedimint.init({
          mnemonic,
          storageScope,
          simNpub,
          forceRecoverOnJoin,
          allowRecoveryOnJoin,
        });
        fedimintRef.current = fedimint;
        openScopeRef.current = storageScope;
        updateFedimint({ initialized: true });
      }

      // PR 5 (v0.1.82+): cold-start reconciliation with balance guard.
      // ───────────────────────────────────────────────────────────────
      // After init, the in-memory client mirrors whatever the OPFS
      // holds. If the user's preferred invite differs from the
      // last-joined invite (drift — typically from a previous-session
      // paste that the old "case (b) silent no-op" stored without
      // actually switching), we may need to wipe + rejoin.
      //
      // CRITICAL: ecash on the OPFS-bound fed is bearer cash. A silent
      // wipe destroys it. So before wiping, peek the balance:
      //   - no Lightning-withdrawable balance → safe to wipe + rejoin
      //                                        silently. Tiny dust cannot
      //                                        be recovered through the UI.
      //   - withdrawable balance && !force    → REFUSE; throw structured
      //                                        error that the UI catches and
      //                                        surfaces as a destroy-confirm
      //                                        modal.
      //   - withdrawable balance && force     → user-confirmed destruction;
      //                                        proceed.
      //
      // This is the load-bearing safety. Without it, a refresh + wrong
      // fed pick destroys notes purely and simply (reproduced twice
      // during v0.1.81 testing).
      const walletIsJoined = fedimint.isJoined();
      const walletFederationId = fedimint.getFederationId();
      // v3.4.x sim-mode fix: the sim wallet exposes a single synthetic
      // federation id (SIM_FEDERATION_ID) that never equals the real
      // community invite's expected fed id, so shouldReconcileFederation()
      // returns true on every re-init — driving a perpetual wipe→rejoin
      // churn that leaves fedimint.joined flapping false (ChamaBar stuck on
      // "Reconnect", Browse stuck on "reconnect to see what's trading").
      // Sim has no real bearer ecash to protect, so the reconcile/fund-loss
      // guard is meaningless here; bypass it like probeReachable() and the
      // wallet factory already do. Real mode is unaffected.
      // H4: compare federation ids when they can be known. An unlisted invite
      // has no locally known id; read it (remembered route, or the bridge's
      // public preview) so a wallet already on it is not taken for drift.
      let resolvedDesiredFederationId = desiredFederationId;
      if (!resolvedDesiredFederationId && preserveFederations && walletIsJoined && isNativeBridgeModeOn()) {
        resolvedDesiredFederationId = await federationIdForInvite(desiredInvite, fedimint);
      }
      let driftDetected = !isSimModeOn() && (preserveFederations
        ? walletDrifted({
          walletIsJoined,
          walletFederationId,
          desiredFederationId: resolvedDesiredFederationId,
          previousActiveInvite,
          desiredInvite,
        })
        : shouldReconcileFederation({
          previousActiveInvite,
          desiredInvite,
          walletIsJoined,
          walletFederationId,
        }));

      // A native wallet may boot with the legacy (first) database active even
      // though the selected community belongs to another federation. Select
      // (or create) that federation's own database before the destructive
      // drift reconciliation path gets a chance to run.
      if (driftDetected && preserveFederations && isNativeBridgeModeOn()) {
        assertNoMoneyFlowForFederationMove();
        if (activePubkey && walletFederationId) {
          const parkedInvite = parkedInviteFor(activePubkey, walletFederationId, previousActiveInvite);
          const parkedBalanceMsats = await fedimint.getBalance().catch(() => undefined);
          if (parkedInvite) {
            rememberArbiterFederationRoute(activePubkey, {
              federationId: walletFederationId,
              inviteCode: parkedInvite,
              storageScope: getArbiterFederationRoute(activePubkey, walletFederationId)?.storageScope ?? activePubkey,
              lastBalanceMsats: parkedBalanceMsats,
            });
          }
        }
        await fedimint.switchFederationPreserving(desiredInvite);
        driftDetected = false;
      }
      // Browser: park the open file under its own federation and open the
      // desired federation's file instead of wiping (H4).
      if (driftDetected && preserveFederations && !isNativeBridgeModeOn() && activePubkey && walletFederationId && storageScope) {
        const plan = planBrowserDrift({
          pubkey: activePubkey,
          walletFederationId,
          openScope: storageScope,
          desiredFederationId: resolvedDesiredFederationId,
          previousActiveInvite,
        });
        if (plan.kind === "refuse") {
          const err = new Error(
            plan.reason === "target-unreadable"
              ? "Chama couldn't reach that federation to check it, so it didn't switch. Nothing was changed."
              : "Chama found a wallet where this one should go, so it didn't switch. Nothing was changed.",
          ) as Error & { code?: string };
          err.code = plan.reason === "target-unreadable"
            ? "RECONCILE_REFUSED_FEDERATION_UNREADABLE"
            : "RECONCILE_REFUSED_SCOPE_COLLISION";
          // Close the wallet that was opened for the check, so the screen
          // never shows one federation's wallet under another's trades.
          try { await fedimint.cleanup(); } catch {}
          fedimintRef.current = null;
          bridgeRef.current = null;
          healthRef.current = { ok: null, at: null };
          openScopeRef.current = null;
          throw err;
        }
        if (plan.kind === "park") {
          assertNoMoneyFlowForFederationMove();
          rememberRouteOrThrow(activePubkey, {
            ...plan.park,
            lastBalanceMsats: await fedimint.getBalance().catch(() => undefined),
          });
          try { await fedimint.cleanup(); } catch {}
          fedimintRef.current = null;
          bridgeRef.current = null;
          healthRef.current = { ok: null, at: null };
          openScopeRef.current = null;
          clearActiveInvite();
          storageScope = plan.targetScope;
          fedimint = buildClient();
          await fedimint.init({
            mnemonic,
            storageScope,
            simNpub,
            forceRecoverOnJoin,
            allowRecoveryOnJoin,
          });
          fedimintRef.current = fedimint;
          openScopeRef.current = storageScope;
          updateFedimint({ initialized: true });
          driftDetected = false;
        }
        // "replace-if-empty" falls through to the balance-guarded path below.
      }
      if ((import.meta as any).env?.DEV) {
        console.info("[chama] initFedimint route", {
          userCommunity,
          explicitInvite: explicitInvite ? explicitInvite.slice(0, 24) + "…" : null,
          communityInvite: communityInvite ? communityInvite.slice(0, 24) + "…" : null,
          desiredInvite: desiredInvite.slice(0, 24) + "…",
          previousActiveInvite: previousActiveInvite ? previousActiveInvite.slice(0, 24) + "…" : null,
          walletIsJoined,
          walletFederationId,
          driftDetected,
        });
      }

      if (driftDetected) {
        if (bondedArbiter) {
          const err = new Error(
            "This arbiter federation has no preserved storage route. Chama refused to reset any arbiter ecash. Re-select the federation to repair the route.",
          );
          (err as Error & { code?: string }).code = "ARBITER_FEDERATION_ROUTE_MISSING";
          throw err;
        }
        const fundingSignal = fundingInProgressRef.current;
        const fundingInFlight = !!fundingSignal && !fundingSignal.aborted;
        if (fundingInFlight || claimPayoutInProgressRef.current) {
          const err = new Error(
            fundingInFlight
              ? "Refusing to switch federations while a funding operation is in progress."
              : "Refusing to switch federations while a claim payout is in progress.",
          );
          (err as Error & { code?: string }).code = "RECONCILE_REFUSED_MONEY_FLOW_IN_PROGRESS";
          throw err;
        }

        // Unknown stays unknown (Jet, 6.4.25): a failed read, or anything
        // that is not a whole non-negative amount, is never treated as 0.
        const reconcileWallet = fedimint;
        const decision = await decideReconcileBalance(() => reconcileWallet.getBalance(), force);
        if (decision.kind === "unknown") {
          // Same rule and wording as switchFederation's unknown-balance
          // refusal. No amount rides on this error, so no handler can mistake
          // it for an empty wallet and switch without asking.
          const unknownErr = new Error(
            "Chama couldn't read this wallet's balance, so it won't switch " +
            "communities right now. Nothing was changed. Close other Chama tabs " +
            "and try again.",
          ) as Error & { code?: string; previousActiveInvite?: string; desiredInvite?: string };
          unknownErr.code = "RECONCILE_REFUSED_BALANCE_UNKNOWN";
          unknownErr.previousActiveInvite = previousActiveInvite ?? "";
          unknownErr.desiredInvite = desiredInvite;
          throw unknownErr;
        }
        if (decision.kind === "refuse") {
          const opfsBalanceMsats = decision.balanceMsats;
          const sats = Math.floor(opfsBalanceMsats / 1000);
          const refuseErr = new Error(
            `Refusing to switch federations: ${sats} sats are held on ` +
            `your current federation and would be permanently destroyed ` +
            `when the local wallet is wiped. Move funds out (Lightning ` +
            `withdrawal) before switching, or confirm destruction explicitly.`,
          ) as Error & { code?: string; balanceMsats?: number; previousActiveInvite?: string; desiredInvite?: string };
          refuseErr.code = "RECONCILE_REFUSED_NONZERO_BALANCE";
          refuseErr.balanceMsats = opfsBalanceMsats;
          refuseErr.previousActiveInvite = previousActiveInvite ?? "";
          refuseErr.desiredInvite = desiredInvite;
          throw refuseErr;
        }
        const opfsBalanceMsats = decision.balanceMsats;
        // H4: a wallet that could not be parked is only replaced when it was
        // read as empty, or the person confirmed. Dust is no longer deleted.
        if (preserveFederations && !force && (opfsBalanceMsats ?? 0) > 0) {
          const refuseErr = new Error(
            `Refusing to switch federations: ${Math.floor((opfsBalanceMsats ?? 0) / 1000)} sats are held on ` +
            `your current federation and Chama couldn't keep that wallet aside. Nothing was changed.`,
          ) as Error & { code?: string; balanceMsats?: number; previousActiveInvite?: string; desiredInvite?: string };
          refuseErr.code = "RECONCILE_REFUSED_NONZERO_BALANCE";
          refuseErr.balanceMsats = opfsBalanceMsats ?? 0;
          refuseErr.previousActiveInvite = previousActiveInvite ?? "";
          refuseErr.desiredInvite = desiredInvite;
          throw refuseErr;
        }

        // Replace path: a balance that was read and is empty or dust, OR
        // force === true (the person confirmed).
        console.warn(
          "[chama] reconcile: wiping OPFS to switch federations",
          {
            previous: previousActiveInvite
              ? previousActiveInvite.slice(0, 24) + "…"
              : "(untracked OPFS)",
            desired: desiredInvite.slice(0, 24) + "…",
            balanceMsats: opfsBalanceMsats,
            forced: force,
          },
        );
        try { await fedimint.cleanup(); } catch {}
        fedimintRef.current = null;
        bridgeRef.current = null;
        healthRef.current = { ok: null, at: null };
        // H4: a file a remembered route points at is a parked wallet.
        if (preserveFederations && activePubkey && storageScope
          && scopeHoldsParkedWallet(activePubkey, storageScope, walletFederationId)) {
          const err = new Error(
            "This wallet is kept for another federation, so Chama won't replace it. Nothing was changed.",
          ) as Error & { code?: string };
          err.code = "RECONCILE_REFUSED_PARKED_WALLET";
          throw err;
        }
        try {
          await resetLocalFedimintWallet({ storageScope });
        } catch (e) {
          console.warn("[chama] reconcile wipe threw (non-fatal):", e);
        }
        clearActiveInvite();

        // Re-create + init against the now-empty OPFS so joinFederation
        // below lands on the desired fed cleanly (no v0.1.69 case-c
        // throw, no case-b silent no-op).
        fedimint = buildClient();
        await fedimint.init({
          mnemonic,
          storageScope,
          simNpub,
          forceRecoverOnJoin,
          allowRecoveryOnJoin,
        });
        fedimintRef.current = fedimint;
        openScopeRef.current = storageScope;
      }

      const effectiveInvite = desiredInvite;
      const usingCommunityPinnedInvite =
        !!communityInvite && effectiveInvite === communityInvite && !persistCustom;
      const staleCustomOverriddenByCommunity =
        !!communityInvite && effectiveInvite === communityInvite && !explicitInvite;
      const usingCustom =
        persistCustom
        && !staleCustomOverriddenByCommunity
        && (!!explicitInvite || hasCustomFederation());

      // Join federation (idempotent in the SDK when already on the
      // same fed; lands cleanly on the new fed when post-wipe).
      const reopenedWallet = fedimint.isJoined();
      const federationId = await fedimint.joinFederation(effectiveInvite);
      if (activePubkey && mnemonic) {
        markCachedSeedFederationJoined(activePubkey);
      }

      // H4: every successful join records (or refreshes) the joined
      // federation's route, so its wallet is listed and found again. This also
      // adopts the pre-multi-federation database as the first route, which
      // preserves balances minted before routes existed in place.
      if (preserveFederations && activePubkey && federationId) {
        const joinedRoute = routeAfterJoin({
          pubkey: activePubkey,
          joinedFederationId: federationId,
          joinedInvite: effectiveInvite,
          desiredFederationId: resolvedDesiredFederationId,
          reopenedWallet,
          openScope: isNativeBridgeModeOn() ? null : storageScope,
          native: isNativeBridgeModeOn(),
        });
        if (joinedRoute) {
          try {
            rememberArbiterFederationRoute(activePubkey, joinedRoute);
          } catch (routeErr) {
            console.warn("[chama] couldn't record the joined federation's route:", routeErr);
          }
        }
      }

      // PR 5: record the actually-joined invite so the next cold start
      // can reconcile if the user later switches preference.
      setActiveInvite(effectiveInvite);
      if (usingCustom && explicitInvite && persistCustom) {
        setCustomFederationInvite(effectiveInvite);
      } else if (usingCommunityPinnedInvite || staleCustomOverriddenByCommunity) {
        setCustomFederationInvite("");
      }

      // Construct the bridge now that we have a working wallet
      bridgeRef.current = new EscrowFedimintBridge(
        clientRef.current,
        fedimint,
        signerRef.current
      );

      // Read initial balance
      let balanceMsats = 0;
      let initialBalanceReadFailed = false;
      try {
        balanceMsats = await fedimint.getBalance();
      } catch {
        // fresh wallet — balance fetch may fail briefly after join. The 0
        // below is a placeholder, not a reading, so it is marked unread.
        initialBalanceReadFailed = true;
      }

      // v0.1.68: Drain any pending-redemption stash in the background.
      // ─────────────────────────────────────────────────────────────────
      // If a previous session died between CLAIM publish and redeem
      // complete (the sm_moadjfkb_9ue9pd5p failure mode), oobNotes are
      // sitting in localStorage waiting to be redeemed. Fire the drain
      // fire-and-forget: onBalanceUpdate (wired above) will push the
      // new balance into state as redemptions land, so the user sees
      // balance tick up without a blocking spinner on init.
      //
      // Drain errors are already logged inside drainPendingRedemptions;
      // the outer .catch here is defense-in-depth against an unexpected
      // throw outside the per-entry try blocks.
      drainPendingRedemptions(fedimint, {
        onCredited: (entry) => recordClaimCredit(entry.escrowId, entry.amountMsats),
      }).catch((e) =>
        console.warn("[chama] pending-redemption drain error:", e)
      );

      // Re-absorb any Fedi funding notes stranded mid-lock (the fund-loss
      // mirror of the redemption drain): a prior session that spent ecash out
      // of Fedi but died before the LOCK published left bearer notes in the
      // funding stash. No-ops outside a Fedi runtime. Fire-and-forget;
      // onBalanceUpdate reflects Fedi balance as notes land.
      drainPendingFundings({
        loadEscrow: (id) => clientRef.current ? clientRef.current.loadEscrow(id) : Promise.resolve(null),
        hashNotes,
      }).catch((e) =>
        console.warn("[chama] pending-funding drain error:", e)
      );

      // #37: settle any SDK-wallet lock attempt stranded mid-flight (the
      // native/browser mirror of the Fedi drain above). Fail-closed decision
      // table per entry: a LOCK committed with our notes clears the entry;
      // provably-uncommitted notes are re-absorbed into the wallet; unknown
      // trade state keeps the entry untouched. Never runs on sim/testnet
      // (their fake notes never enter this stash). Fire-and-forget; a
      // balance refresh makes a successful re-absorb visible immediately.
      if (!isSimModeOn() && !isTestnetMode() && bridgeRef.current) {
        drainPendingNativeLocks(bridgeRef.current.nativeLockRecoveryDeps())
          .then((summary) => {
            if (summary.reabsorbed > 0 || summary.clearedDead > 0) {
              refreshBalanceRef.current?.().catch(() => {});
            }
          })
          .catch((e) =>
            console.warn("[chama] pending-native-lock drain error:", e)
          );
      }

      // v0.1.69: Seed health check + staleness republish.
      // ─────────────────────────────────────────────────────────────────
      // Query relays for the current seed event and republish if it's
      // older than SEED_REPUBLISH_INTERVAL_MS (7 days). Also records
      // health info (relay count, timestamps) to localStorage for UI
      // consumption in a future release.
      //
      // Fresh-generation case: if getOrCreateSeed just generated a new
      // seed this session, its created_at ≈ now, so the staleness check
      // returns false and no republish happens — satisfying the "only
      // republish on recovery, not fresh generation" rule naturally.
      //
      // Fire-and-forget, matches the v0.1.68 drain pattern. Non-blocking
      // so UI transitions to the "joined" state without waiting.
      if (mnemonic && !signerRef.current?.requiresUserAction && !isTestnetMode() && !isSimModeOn()) {
        checkAndMaybeRepublishSeed(
          clientRef.current!,
          signerRef.current!
        ).catch((e) =>
          console.warn("[chama] seed health check error:", e)
        );
      }

      // PR 5: a successful join is itself proof of reachability — seed
      // the health cache so the first invoice doesn't have to probe.
      // v0.3.1 Phase 3 caveat: this optimism is WRONG in the
      // broken-quorum case (Bitcoin Principles production smoke: join
      // succeeded against a federation with 3-of-4 guardians dead,
      // because join only requires reading public federation info
      // which any single guardian can serve; but mint operations need
      // the threshold and fail downstream). The boot probe below
      // overrides this seed when it actually exercises mint-touching
      // RPC — that's the only check that catches broken-quorum.
      const joinedAt = Date.now();
      healthRef.current = { ok: true, at: joinedAt };
      updateFedimint({
        initialized: true,
        joined: true,
        federationId,
        federationName: federationNameForInvite(effectiveInvite)
          ?? (usingCustom ? "External route" : BP_FEDERATION_NAME),
        isCustom: usingCustom,
        balanceMsats,
        balanceReadFailed: initialBalanceReadFailed,
        busy: false,
        error: null,
        lastHealthOk: true,
        lastHealthAt: joinedAt,
        // Reset boot probe to pending; the probe below sets ok/failed.
        bootProbeState: "pending",
      });

      vibrate([40, 20, 40, 20, 80]);

      // v0.3.1 Phase 3: cold-boot federation probe. Start it after a
      // successful join, but deliberately do NOT await it. The picker can
      // land on Browse as soon as the wallet is joined; pending is already a
      // non-gating state and the just-in-time money-operation probes remain
      // the safety boundary. If a newer init replaces this client before the
      // probe settles, ignore the stale result.
      //
      // Probe1 vs probe2:
      //   probe1 — this block, fires once per initFedimint
      //   probe2 — the just-in-time check inside createFundingInvoice
      //            (line ~1614) and escrow-bridge probes at lock/claim.
      //   Probe2 sites are unchanged and remain authoritative before
      //   money moves; probe1 is the early warning shown from Browse.
      void fedimint.probeReachable().then(() => {
        if (fedimintRef.current !== fedimint) return;
        const probeOkAt = Date.now();
        healthRef.current = { ok: true, at: probeOkAt };
        updateFedimint({
          bootProbeState: "ok",
          lastHealthOk: true,
          lastHealthAt: probeOkAt,
        });
      }).catch((probeErr) => {
        if (fedimintRef.current !== fedimint) return;
        // Probe failed — joined the fed but it's structurally broken
        // (e.g., quorum dead). Override the optimistic ok seed above.
        // The ChamaBar "⚠ Chama unreachable · Reconnect →" pill picks
        // up bootProbeState=failed and the Fund + Claim buttons gate
        // themselves on the same flag.
        const probeFailedAt = Date.now();
        const probeMsg = probeErr instanceof Error ? probeErr.message : String(probeErr);
        console.warn("[chama] boot probe failed:", probeMsg);
        healthRef.current = { ok: false, at: probeFailedAt };
        updateFedimint({
          bootProbeState: "failed",
          lastHealthOk: false,
          lastHealthAt: probeFailedAt,
        });
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const code = (e as Error & { code?: string })?.code;
      if (code === "FEDIMINT_RECOVERY_REQUIRES_USER_ACTION") {
        // The adapter captures recovery permission when it is constructed.
        // Do not retain a boot-time recovery-disabled client: Reconnect must
        // construct a new instance with allowRecoveryOnJoin=true instead of
        // retrying forever against the same immutable refusal.
        const deferredClient = fedimintRef.current;
        fedimintRef.current = null;
        openScopeRef.current = null;
        bridgeRef.current = null;
        try { await deferredClient?.cleanup(); } catch {}
        updateFedimint({
          initialized: false,
          joined: false,
          busy: false,
          error: message,
        });
      } else {
        updateFedimint({ busy: false, error: message });
      }
      // Worker/RPC failures can reject with a plain string or an object. The
      // UI expects Error.message; rethrowing the raw value replaced the useful
      // Fedimint diagnostic with the generic "Couldn't join" toast.
      if (e instanceof Error) throw e;
      const normalized = new Error(
        typeof e === "string"
          ? e
          : (() => {
              try { return JSON.stringify(e); } catch { return String(e); }
            })(),
      ) as Error & { code?: string };
      const rawCode = (e as { code?: unknown } | null)?.code;
      if (typeof rawCode === "string") normalized.code = rawCode;
      throw normalized;
    }
  }, [updateFedimint]);

  const setCustomInvite = useCallback((inviteCode: string) => {
    setCustomFederationInvite(inviteCode);
    const trimmed = inviteCode.trim();
    updateFedimint({
      isCustom: !!trimmed,
      federationName: federationNameForInvite(trimmed)
        ?? (trimmed ? "External route" : BP_FEDERATION_NAME),
    });
  }, [updateFedimint]);

  // v0.1.76 fund-loss protection: resetLocalWallet refuses to wipe
  // OPFS if there is a non-zero balance, unless caller passes
  // `force: true`. The UI layer is responsible for surfacing the
  // destruction explicitly to the user before passing force.
  const resetLocalWallet = useCallback(async (
    options: { force?: boolean } = {},
  ) => {
    const { force = false } = options;

    // Read the current balance from the live wallet, if any. If we
    // can't read it, treat as "unknown" and refuse without force —
    // we'd rather false-positive than destroy bearer notes.
    let currentBalanceMsats: number | null = null;
    const clientWasOpen = fedimintRef.current !== null;
    const openFederationId = (() => {
      try { return fedimintRef.current?.isJoined() ? fedimintRef.current.getFederationId() : null; }
      catch { return null; }
    })();
    try {
      if (fedimintRef.current) {
        currentBalanceMsats = await fedimintRef.current.getBalance();
      }
    } catch (e) {
      console.debug("[chama] balance read during reset:", e);
    }

    // Same fail-closed rule as switchFederation: an unreadable balance is not
    // an empty one.
    if (
      !force
      && currentBalanceMsats === null
      && (fedimintRef.current !== null || getActiveInvite() !== null)
    ) {
      const err = new Error(
        "Chama couldn't read this wallet's balance, so it won't reset it. " +
        "Nothing was changed. Close other Chama tabs and try again.",
      );
      (err as Error & { code?: string }).code = "RESET_REFUSED_BALANCE_UNKNOWN";
      throw err;
    }

    if (!force && currentBalanceMsats !== null && currentBalanceMsats > 0) {
      const sats = Math.floor(currentBalanceMsats / 1000);
      const err = new Error(
        `Refusing to reset local wallet: ${sats} sats would be ` +
        `permanently destroyed (Fedimint ecash is bearer cash and ` +
        `lives only in the local wallet file). Use force=true to ` +
        `override after explicit user confirmation.`,
      );
      (err as Error & { code?: string; balanceMsats?: number }).code =
        "RESET_REFUSED_NONZERO_BALANCE";
      (err as Error & { code?: string; balanceMsats?: number })
        .balanceMsats = currentBalanceMsats;
      throw err;
    }

    // H4: reset only the file of the wallet that is actually open. With no
    // open wallet the identity's first file is the target, and that file
    // may be a wallet kept for another federation: never wipe one of those.
    const activePubkey = await signerRef.current?.getPublicKey().catch(() => null) ?? null;
    const resetScope = (!isNativeBridgeModeOn() && clientWasOpen ? openScopeRef.current : null) ?? activePubkey;
    // Not even a confirmed reset may wipe a wallet kept for another federation.
    if (
      !isSimModeOn() && !isNativeBridgeModeOn() && activePubkey && resetScope
      && scopeHoldsParkedWallet(activePubkey, resetScope, openFederationId)
    ) {
      const err = new Error(
        "This wallet is kept for another federation, so Chama won't reset it. Nothing was changed.",
      );
      (err as Error & { code?: string }).code = "RESET_REFUSED_PARKED_WALLET";
      throw err;
    }

    // Tear down the in-memory wallet first so the OPFS delete isn't
    // blocked by the WASM worker holding the database open.
    try {
      await fedimintRef.current?.cleanup();
    } catch (e) {
      console.debug("[chama] fedimint cleanup during reset:", e);
    }
    fedimintRef.current = null;
    bridgeRef.current = null;
    clearSeedCache();
    healthRef.current = { ok: null, at: null };
    clearActiveInvite();

    openScopeRef.current = null;
    await resetLocalFedimintWallet({ storageScope: resetScope });

    updateFedimint({
      initialized: false,
      joined: false,
      federationId: null,
      balanceMsats: 0,
      busy: false,
      error: null,
      lastHealthOk: null,
      lastHealthAt: null,
    });
  }, [updateFedimint]);

  // PR 5: switchFederation — production-grade fed switching.
  // ──────────────────────────────────────────────────────────────────────
  // Composed action: reset + reinit-with-new-invite, as one user-facing
  // operation. Promoted from devSwitchFederation in PR 5 — the prior
  // localStorage.chama_dev_fed_switch gate has been dropped.
  //
  // Safety: the v0.1.76 fund-loss guard refuses if the balance is
  // Lightning-withdrawable unless `{ force: true }` is passed. Fedimint
  // ecash is bearer cash and lives only in the local OPFS file — wiping
  // it without checking has destroyed real user sats in the past. Callers
  // (UI) must only pass force after explicit user confirmation.
  const switchFederation = useCallback(async (
    inviteCode: string,
    options: { force?: boolean; persistCustom?: boolean } = {},
  ) => {
    const { force = false } = options;
    const persistCustom = options.persistCustom !== false;

    const trimmed = inviteCode.trim();
    if (!trimmed.startsWith("fed1")) {
      throw new Error("Invite code must start with 'fed1'");
    }

    // H4: every wallet keeps one database per federation (bonded arbiters
    // always did). The open wallet is parked under its federation and stays
    // reachable by switching back; nothing is wiped to make room.
    const preserveFederations = !isSimModeOn();
    const activePubkey = await signerRef.current?.getPublicKey().catch(() => null) ?? null;
    const currentFederationId = fedimintRef.current?.getFederationId() ?? null;
    const currentInvite = currentFederationId
      ? parkedInviteFor(activePubkey, currentFederationId, getActiveInvite())
      : null;
    const targetFederationId = preserveFederations && currentFederationId
      ? (activePubkey ? federationIdForRememberedInvite(activePubkey, trimmed) : null)
        ?? await federationIdForInvite(trimmed, fedimintRef.current)
      : expectedFederationIdForInvite(trimmed);
    // An invite whose federation can't be read can't be given its own
    // wallet. Refuse rather than fall back to replacing the open one.
    if (preserveFederations && activePubkey && currentFederationId && currentInvite && !targetFederationId) {
      const err = new Error(
        "Chama couldn't reach that federation to check it, so it didn't switch. Nothing was changed.",
      );
      (err as Error & { code?: string }).code = "SWITCH_REFUSED_FEDERATION_UNREADABLE";
      throw err;
    }

    if (preserveFederations && activePubkey && targetFederationId && currentFederationId && currentInvite) {
      // Even a confirmed switch closes the open wallet, so it waits for a
      // live funding or claim to finish.
      assertNoMoneyFlowForFederationMove();
      const parkedBalanceMsats = await fedimintRef.current?.getBalance().catch(() => undefined);
      const currentRoute = getArbiterFederationRoute(activePubkey, currentFederationId);
      // The way back is saved before the wallet is closed, or nothing moves.
      rememberRouteOrThrow(activePubkey, {
        federationId: currentFederationId,
        inviteCode: currentInvite,
        storageScope: (isNativeBridgeModeOn() ? null : openScopeRef.current)
          ?? currentRoute?.storageScope ?? activePubkey,
        lastBalanceMsats: parkedBalanceMsats,
      });
      const targetRoute = getArbiterFederationRoute(activePubkey, targetFederationId);
      const targetWasKept = targetRoute !== null;
      const writtenTargetRoute = rememberArbiterFederationRoute(activePubkey, {
        federationId: targetFederationId,
        // An unlisted invite never replaces the one the wallet reopens with.
        inviteCode: inviteToRemember(targetRoute?.inviteCode, trimmed),
        storageScope: targetRoute?.storageScope ?? scopeForFederation(activePubkey, targetFederationId),
      });

      console.info("[chama] selecting preserved arbiter federation", targetFederationId);
      updateFedimint({ busy: true, error: null });
      try {
        if (persistCustom) setCustomFederationInvite(trimmed);
        else setCustomFederationInvite("");

        if (isNativeBridgeModeOn()) {
          const fedimint = fedimintRef.current!;
          const federationId = await fedimint.switchFederationPreserving(trimmed);
          setActiveInvite(trimmed);
          bridgeRef.current = new EscrowFedimintBridge(
            clientRef.current!,
            fedimint,
            signerRef.current!,
          );
          const balanceMsats = await fedimint.getBalance();
          updateFedimint({
            initialized: true,
            joined: true,
            federationId,
            // Jet (6.4.26-rc.7): without this the name stayed the wallet
            // switched away from, and "Withdraw as ecash" said the note only
            // works on Bitcoin Life while it was minted on another federation.
            federationName: federationNameForInvite(trimmed)
              ?? (persistCustom ? "External route" : BP_FEDERATION_NAME),
            balanceMsats,
            busy: false,
            error: null,
            lastHealthOk: true,
            lastHealthAt: Date.now(),
          });
        } else {
          try { await fedimintRef.current?.cleanup(); } catch {}
          fedimintRef.current = null;
          bridgeRef.current = null;
          openScopeRef.current = null;
          healthRef.current = { ok: null, at: null };
          clearActiveInvite();
          updateFedimint({
            initialized: false,
            joined: false,
            federationId: null,
            balanceMsats: 0,
            busy: true,
            error: null,
          });
          await initFedimint(trimmed, { persistCustom });
        }
        return;
      } catch (e) {
        // Browser switching releases the old OPFS handle before opening the
        // target. If the target federation is unreachable, immediately reopen
        // the preserved prior route so a failed community tap cannot leave the
        // arbiter disconnected (and can never fall into the destructive
        // single-wallet revert path).
        if (!isNativeBridgeModeOn() && currentInvite) {
          try {
            try { await fedimintRef.current?.cleanup(); } catch {}
            fedimintRef.current = null;
            bridgeRef.current = null;
            clearActiveInvite();
            await initFedimint(currentInvite, { persistCustom: false });
          } catch (restoreError) {
            console.error("[chama] couldn't reopen preserved arbiter federation", restoreError);
          }
        }
        // #64 follow-up: the target's route was written before the join. If
        // it is new and the target never opened, forget it, or a failed switch
        // leaves an empty wallet listed as kept.
        const openFederationId = (() => {
          try { return fedimintRef.current?.getFederationId()?.trim().toLowerCase() ?? null; }
          catch { return null; }
        })();
        // A wallet that needs recovery exists and may hold sats: keep its route.
        const needsRecovery = (e as { code?: string } | null)?.code === "FEDIMINT_RECOVERY_REQUIRES_USER_ACTION";
        if (!targetWasKept && !needsRecovery && openFederationId !== targetFederationId) {
          forgetUnjoinedFederationRoute(activePubkey, writtenTargetRoute);
        }
        const message = e instanceof Error ? e.message : String(e);
        updateFedimint({ busy: false, error: message });
        throw e;
      }
    }

    // v0.1.76 fund-loss protection: balance-aware refusal. v0.7.2
    // aligns this with the recovery UI: sub-fee dust cannot be sent out
    // through Lightning, so it should not strand users behind a
    // "Recover 0 sats" modal.
    let currentBalanceMsats: number | null = null;
    try {
      if (fedimintRef.current) {
        currentBalanceMsats = await fedimintRef.current.getBalance();
      }
    } catch (e) {
      console.debug("[chama] switch-fed: balance read failed:", e);
    }
    // A switch wipes the wallet file, so it must never run under a live
    // funding or claim: their sats may not show in the balance yet.
    // Outside the sandbox no wallet is wiped here (see Step 2), so a
    // confirmation discards nothing and skips no guard: a forced switch of a
    // funded wallet would only close it and then be refused on reopen.
    const mayDiscard = force && !preserveFederations;
    if (!mayDiscard && (fundingInProgressRef.current?.aborted === false || claimPayoutInProgressRef.current)) {
      const err = new Error(
        "A payment is still in progress, so Chama won't switch communities yet. Try again when it finishes.",
      );
      (err as Error & { code?: string }).code = "SWITCH_REFUSED_MONEY_FLOW_IN_PROGRESS";
      throw err;
    }

    // Fail closed when the balance can't be read. A wallet that failed to
    // open (another tab, busy storage) or whose balance read threw may still
    // hold funds, and its file holds the only copy of the browser seed.
    // Wiping it on an unknown balance is how a funded wallet disappears.
    if (
      !mayDiscard
      && currentBalanceMsats === null
      && (fedimintRef.current !== null || getActiveInvite() !== null)
    ) {
      const err = new Error(
        "Chama couldn't read this wallet's balance, so it won't switch " +
        "communities right now. Nothing was changed. Close other Chama tabs " +
        "and try again.",
      );
      (err as Error & { code?: string }).code = "SWITCH_REFUSED_BALANCE_UNKNOWN";
      throw err;
    }
    if (
      !mayDiscard
      && currentBalanceMsats !== null
      // H4: this path replaces the open wallet, so once wallets are kept per
      // federation, even dust is refused here rather than deleted.
      && (balanceBlocksFederationSwitch(currentBalanceMsats) || (preserveFederations && currentBalanceMsats > 0))
    ) {
      const sats = Math.floor(currentBalanceMsats / 1000);
      const err = new Error(preserveFederations
        ? `Chama couldn't keep this wallet aside, so it won't switch while it holds ${sats} sats. ` +
          `Send them to your own wallet first, then switch. Nothing was changed.`
        : `These ${sats} practice sats are erased if you switch. Confirm to switch anyway.`,
      );
      (err as Error & { code?: string; balanceMsats?: number }).code =
        "SWITCH_REFUSED_NONZERO_BALANCE";
      (err as Error & { code?: string; balanceMsats?: number })
        .balanceMsats = currentBalanceMsats;
      throw err;
    }

    console.info("[chama] switching federation to", trimmed.slice(0, 24) + "...");
    updateFedimint({ busy: true, error: null });

    try {
      // Step 1 — tear down the current wallet (terminates worker, releases OPFS handle)
      try {
        await fedimintRef.current?.cleanup();
      } catch (e) {
        console.debug("[chama] switch-fed: cleanup threw (non-fatal):", e);
      }
      fedimintRef.current = null;
      bridgeRef.current = null;
      // NOTE: do NOT clearSeedCache() here. The Fedimint seed is per-pubkey
      // (encrypted to the user's own Nostr identity), not per-federation —
      // it survives a fed switch unchanged. Clearing it forces the next
      // initFedimint to re-query Nostr for the seed, which races against
      // post-teardown relay warmup and trips the v0.1.74 seed-safety
      // guard. v0.1.85 smoke testing showed this caused a 100% federation-
      // switch failure rate (every community-pill tap re-fetched the seed
      // from cold relays). The cache stays valid through the switch.
      healthRef.current = { ok: null, at: null };
      // Clear the active-invite record now; initFedimint(trimmed) below
      // will write the new one once the join succeeds.
      clearActiveInvite();

      // Step 2 — wipe OPFS file + rotate filename so init() opens a fresh DB.
      // H4: with wallets kept per federation nothing is wiped here; the
      // re-init below picks the target's own file, and any wallet it finds
      // on the wrong federation goes through initFedimint's guarded path.
      if (!preserveFederations) await resetLocalFedimintWallet({ storageScope: activePubkey });
      openScopeRef.current = null;

      // Step 3 — persist only Advanced/Sandbox/custom switches as custom
      // overrides. Community taps pass persistCustom:false; those should
      // clear stale custom state so the selected community's pinned invite
      // remains the source of truth on reload.
      if (persistCustom) setCustomFederationInvite(trimmed);
      else setCustomFederationInvite("");

      // Step 4 — clear React state so initFedimint can rebuild from scratch.
      // Reset health probe cache too — the new fed needs its own probe.
      updateFedimint({
        initialized: false,
        joined: false,
        federationId: null,
        balanceMsats: 0,
        lastHealthOk: null,
        lastHealthAt: null,
        busy: true,
        error: null,
      });

      // Step 5 — re-init with the new invite. Reuses the existing
      // initFedimint flow which probes the Nostr seed, joins the new
      // fed, and wires up the balance subscriber.
      await initFedimint(trimmed, { persistCustom });

      console.info("[chama] federation switch complete");
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error("[chama] federation switch failed:", message);
      updateFedimint({ busy: false, error: message });
      throw e;
    }
  }, [updateFedimint, initFedimint]);

  // PR 5: federation health gate.
  // ──────────────────────────────────────────────────────────────────────
  // Invoice generation is the moment users discover whether the federation
  // can actually transact. A successful join proves reachability at join
  // time, but mid-session the federation may go unreachable (the iroh-
  // canary failure mode) without producing any other surface signal. If
  // we let the user generate an invoice against an unreachable federation,
  // payments to it become orphaned.
  //
  // Cache discipline: 30s TTL. After a successful join/switch we seed
  // ok=true so the first invoice within 30s is fast. Failed probes are
  // also cached — repeat clicks within 30s see the same refusal without
  // hammering the federation.
  const HEALTH_TTL_MS = 30_000;

  const createFundingInvoice = useCallback(async (
    amountMsats: number,
    description: string = "Chama wallet top-up",
    onReceiveState?: (kind: LnReceiveStateKind) => void,
    meta?: ChamaOperationMeta,
    onGateway?: (gateway: InvoiceGatewayInfo) => void,
    expirySeconds?: number,
  ) => {
    const fedimint = fedimintRef.current;
    if (!fedimint || !fedimint.isInitialized() || !fedimint.isJoined()) {
      markFedimintWalletNotReady();
      throw new Error(FEDIMINT_WALLET_NOT_READY);
    }

    // Health gate: refuse if the most recent probe failed and is still
    // fresh; probe now if the cache is stale or empty.
    const cached = healthRef.current;
    const now = Date.now();
    const fresh = cached.at !== null && (now - cached.at) < HEALTH_TTL_MS;

    let healthy: boolean;
    if (fresh && cached.ok !== null) {
      healthy = cached.ok;
    } else {
      try {
        await fedimint.probeReachable();
        healthy = true;
        healthRef.current = { ok: true, at: now };
        updateFedimint({ lastHealthOk: true, lastHealthAt: now });
      } catch (e) {
        healthy = false;
        healthRef.current = { ok: false, at: now };
        updateFedimint({ lastHealthOk: false, lastHealthAt: now });
        console.warn("[chama] federation probe failed:", e);
      }
    }

    if (!healthy) {
      const fedName = stateRef.current?.fedimint.federationName ?? "(unknown)";
      throw new Error(
        `Wallet temporarily can't receive — federation ${fedName} unreachable. ` +
        `Try again in a moment.`,
      );
    }

    try {
      const invoice = await fedimint.createInvoice(
        amountMsats, description, onReceiveState, meta, onGateway, expirySeconds,
      );
      const receiveOkAt = Date.now();
      healthRef.current = { ok: true, at: receiveOkAt };
      updateFedimint({ lastHealthOk: true, lastHealthAt: receiveOkAt });
      return invoice;
    } catch (e) {
      // A refused invoice is not evidence that the federation is unreachable.
      // Invalidate the probe cache so the next attempt checks actual health.
      healthRef.current = { ok: null, at: null };
      updateFedimint({ error: errorText(e), lastHealthOk: null, lastHealthAt: null });
      throw e;
    }
  }, [markFedimintWalletNotReady, updateFedimint]);

  // v0.3.0 Phase 2: atomic fund-and-lock orchestrator. Composes the
  // existing createFundingInvoice + lockAndPublishAction into a single
  // flow with a phase callback for granular UI updates. The pure
  // orchestrator lives in src/payments/fund-and-lock.ts (testable
  // without React); this binding wires it to the live wallet.
  const fundAndLockAction = useCallback(async (
    escrowId: string,
    opts: {
      amountMsats: number;
      /** E1.1 arbiter insurance: extra msats folded into the funding
       *  invoice ON TOP of amountMsats so the wallet retains the funder's
       *  0.25% premium after the lock spend (which independently consumes
       *  state.amountMsats). Required alongside the trade for balance funding,
       *  but never enters the lock or the #37 intent stash. Ignored on the Fedi-internal
       *  path (exact-amount — a bump there would over-fund the escrow). */
      premiumMsats?: number;
      description: string;
      fundingMethod?: "lightning" | "onchain" | "nwc" | "ecash" | "balance";
      ecashNotes?: string;
      nwcConnectionString?: string;
      rememberNwc?: boolean;
      savedHandleId?: string;
      paymentDetailsInChat?: boolean;
      selectedItems?: SelectedMenuItem[];
      onPhase: (phase: import("../payments/fund-and-lock.js").FundAndLockPhase) => void;
      signal?: AbortSignal;
    },
  ): Promise<import("../payments/fund-and-lock.js").FundAndLockTerminal> => {
    // Fund moves sats, so honor "one tap = one intent": if the wallet isn't
    // ready yet (e.g. relays/init still settling), wait a bounded window on THIS
    // tap and proceed if it becomes ready — but never queue a deferred payment.
    // On timeout we fail safe below (fresh tap required). ensureFedimintReady is
    // instant when already ready, so the happy path pays no penalty.
    await ensureFedimintReady();
    const fedimint = fedimintRef.current;
    if (!fedimint || !fedimint.isInitialized() || !fedimint.isJoined()) {
      markFedimintWalletNotReady();
      const err = FEDIMINT_WALLET_NOT_READY;
      opts.onPhase({ kind: "lock-failed", error: err });
      return { kind: "lock-failed", error: err };
    }
    if (
      !isSimModeOn() &&
      !isTestnetMode() &&
      opts.amountMsats < minimumRealFundingMsatsForMethod(opts.fundingMethod === "balance" ? "ecash" : opts.fundingMethod)
    ) {
      const err = opts.fundingMethod === "ecash" || opts.fundingMethod === "onchain"
        ? `${minimumAtomicFundingMessage()} Enter a positive amount for a real escrow.`
        : minimumLightningFundingMessage();
      opts.onPhase({ kind: "lock-failed", error: err });
      return { kind: "lock-failed", error: err };
    }
    // Snapshot the seated buyer BEFORE any external Lightning/on-chain payment
    // can begin. A slow payment may outlive the JOIN hold + hidden grace; the
    // bridge carries this identity through LOCK, but refuses if a different
    // buyer replaced them meanwhile. This is a money-path preflight: no buyer
    // means no invoice and therefore no sats can leave Alby first.
    let fundingBuyerPubkey: string;
    let seatDeadline: number | undefined;
    let onchainBaselineMsats: number | undefined;
    const walletFailureReason = () => {
      const trade = requireClient().getState(escrowId);
      if (!trade || trade.status !== EscrowStatus.CREATED) return "The listing is no longer open.";
      if (Object.values(trade.joinHolds ?? {}).some(hold => hold && (hold.expiresAt + JOIN_HOLD_LOCK_GRACE_SECONDS) * 1000 <= Date.now())) return "The buyer's seat lapsed.";
      return "The order or participants changed before it could lock.";
    };
    try {
      ({ buyerPubkey: fundingBuyerPubkey, seatDeadline } = await requireBridge().preflightLock(escrowId, { selectedItems: opts.selectedItems, savedHandleId: opts.savedHandleId, paymentDetailsInChat: opts.paymentDetailsInChat }));
      fundingInvoiceSeconds(seatDeadline);
      if (!isSimModeOn()) assertPaidLockRecoveryWritable();
      if (opts.fundingMethod === "onchain") assertOnchainFundingWindow(requireClient().getState(escrowId)!);
    } catch (e) {
      const err = errorText(e, "This trade is not ready to fund");
      opts.onPhase({ kind: "lock-failed", error: err });
      return { kind: "lock-failed", error: err };
    }
    // Fedi generates ecash from whichever federation its wallet currently has
    // selected. Refuse before asking Fedi to spend unless that identity matches
    // the trade's signed route. The bridge repeats this at LOCK time, but this
    // early gate avoids even the safe generate→reabsorb round-trip.
    if (hasFediInternalGenerateEcash() && !isSimModeOn()) {
      const tradeState = requireClient().getState(escrowId);
      const createPayload = tradeState?.eventChain?.[0]?.payload as any;
      const expectedFed = effectiveCreateFederationId(createPayload);
      const walletFed = fedimint.getFederationId()?.trim().toLowerCase() ?? null;
      if (expectedFed && walletFed !== expectedFed) {
        const err = "Fedi is open on a different Chama. Switch to this trade's federation before locking — no ecash was created.";
        opts.onPhase({ kind: "lock-failed", error: err });
        return { kind: "lock-failed", error: err };
      }
    }
    // v0.6.5 funding-operation gate. The shared OPFS wallet's
    // spendNotes call cannot safely overlap with a second runFundAndLock.
    // The ref is the authoritative synchronous read at entry (setState
    // propagation is async — without this, two near-simultaneous Fund
    // taps could both pass the UI gate before React re-renders the
    // disabled button). The setState call drives the UI; the ref
    // stops the race.
    //
    // v0.6.5 follow-up: the ref now holds the AbortSignal of the
    // live run (or null when idle). A non-null + non-aborted ref
    // means a real concurrent call is in flight — reject. A non-null
    // + aborted ref means the previous run was cancelled (the most
    // common cause being React StrictMode's intentional double-mount
    // in dev: first effect mounts run#1, cleanup aborts it, second
    // effect synchronously starts run#2 BEFORE run#1's finally fires
    // and clears the ref). In that case the previous run is dead;
    // let the new run through.
    const inflight = fundingInProgressRef.current;
    if (inflight && !inflight.aborted) {
      const err = "Another funding operation is in progress. Complete it first.";
      opts.onPhase({ kind: "lock-failed", error: err });
      return { kind: "lock-failed", error: err };
    }
    // Capture the signal we'll write to the ref so the finally can
    // compare by identity. If the caller didn't supply one, we mint
    // an internal AbortController so we still have a stable identity
    // to match against.
    const ownSignal = opts.signal ?? new AbortController().signal;
    fundingInProgressRef.current = ownSignal;
    setState(prev => prev.fundingInProgress
      ? prev
      : { ...prev, fundingInProgress: true });
    try {
      const premiumMsats = fundingPremiumMsats(opts.premiumMsats);
      if (opts.fundingMethod === "balance") {
        if (balanceLockBusy.current) {
          const terminal = { kind: "lock-failed" as const, error: "Another balance lock is still running. Try again when it finishes." };
          opts.onPhase(terminal); return terminal;
        }
        balanceLockBusy.current = true;
        try {
          return await lockFromBalance({
            amountMsats: opts.amountMsats, premiumMsats, signal: opts.signal, onPhase: opts.onPhase,
            readSpendable: async () => {
              const balance = await fedimint.getBalance();
              const fed = fedimint.getFederationId();
              const locks = isSimModeOn() || isTestnetMode() ? [] : nativeLockEarmarks(fed);
              const current = stateRef.current;
              const payouts = current?.pubkey && !current.myTradesLoading && !current.claimPayoutInProgress ? payoutEarmarks(current.escrows.values(), current.pubkey, fed, getPayoutRecord) : [undefined];
              return spendableBalanceMsats(balance, locks, payouts);
            },
            getTrade: () => requireClient().getState(escrowId),
            actualAmount: trade => trade.items?.length
              ? (opts.selectedItems ?? []).reduce((sum, item) => sum + item.amountMsats * item.quantity, 0)
              : trade.amountMsats,
            lock: () => lockAndPublishAction(escrowId, {
              savedHandleId: opts.savedHandleId, paymentDetailsInChat: opts.paymentDetailsInChat, selectedItems: opts.selectedItems, buyerPubkey: fundingBuyerPubkey,
            }),
          });
        } finally { balanceLockBusy.current = false; }
      }
      if (hasFediInternalGenerateEcash()) {
        // Fedi Mini-App funding is atomic via stash + re-absorb: ecash spent
        // out of Fedi is committed only once the LOCK publishes with our
        // notesHash; abort, lock-throw, racing tab, reload, or crash all
        // refund. See src/payments/fedi-fund-and-lock.ts. (The SDK-wallet
        // paths below get the same guarantee from the pending-native-locks
        // stash inside bridge.lockAndPublish — #37.)
        const { runFediFundAndLock } = await import("../payments/fedi-fund-and-lock.js");
        return await runFediFundAndLock({
          escrowId,
          amountMsats: opts.amountMsats,
          description: opts.description,
          savedHandleId: opts.savedHandleId, paymentDetailsInChat: opts.paymentDetailsInChat,
          selectedItems: opts.selectedItems,
          onPhase: opts.onPhase,
          signal: opts.signal,
          preflight: async () => { await requireBridge().preflightLock(escrowId, {selectedItems: opts.selectedItems, buyerPubkey: fundingBuyerPubkey, savedHandleId: opts.savedHandleId, paymentDetailsInChat: opts.paymentDetailsInChat}); },
          generateEcash: (amountMsats, memo) => generateFediEcash(amountMsats, memo),
          // Re-absorb WITHOUT expectedMsats — re-absorbing the exact notes we
          // generated is exact, and passing it risks a receive-then-throw that
          // would double-attempt an already-consumed note on the boot drain.
          receiveEcash: (notes) => receiveFediEcash(notes),
          stashFunding: stashPendingFunding,
          markPublishAttempted: markPendingFundingPublishAttempted,
          loadEscrowState: (id) => requireClient().loadEscrow(id),
          assertStashWritable: assertPendingFundingWritable,
          assertNoSavedFunding: assertNoPendingFunding,
          clearFunding: clearPendingFunding,
          hashNotes,
          // lockAndPublishWithEcashAction keeps the stale-suppression swallow
          // (returns state, no throw, on "Cannot LOCK"/"TERMINAL"); we surface
          // the committed notesHash so the orchestrator confirms OUR lock.
          lockAndPublish: async (id, notes, lockOpts) => {
            const state = await lockAndPublishWithEcashAction(id, notes, {
              ...lockOpts,
              buyerPubkey: fundingBuyerPubkey,
              recoveryLane: "fedi",
            });
            return {
              lockedNotesHash: state?.lock?.notesHash ?? null,
              withheldUnreleased: !!state?.lock?.withheld && !state.lock.withheld.releaseEventId,
            };
          },
        });
      }

      // Fedi-shaped runtimes without the internal ecash primitive can't
      // fund at all — refuse BEFORE any #37 bookkeeping (an intent stashed
      // for a flow refused one line later tells a false story — F9).
      if (isFediMiniAppRuntime() || hasFediInternalEcash()) {
        opts.onPhase({ kind: "lock-failed", error: FEDI_ECASH_UNAVAILABLE });
        return { kind: "lock-failed", error: FEDI_ECASH_UNAVAILABLE };
      }

      // #37: a prior lock attempt's stash entry holds bearer notes for THIS
      // trade — settle it BEFORE creating any invoice, or the modal would
      // invite a SECOND payment for a trade whose sats already exist.
      if (!isSimModeOn() && !isTestnetMode()) {
        try {
          const settle = await requireBridge().settlePendingNativeLock(escrowId, {
            ignoreAttemptCap: true,
          });
          // The user may have cancelled while the settle ran — never
          // proceed (especially not into a direct lock) on an aborted
          // signal (review F6).
          if (opts.signal?.aborted) {
            opts.onPhase({ kind: "aborted" });
            return { kind: "aborted" };
          }
          if (settle === "kept") {
            // Couldn't positively resolve (relays degraded / fed mismatch).
            // Refuse to take a new payment — fail-safe, nothing moved.
            const err =
              "Chama is still recovering your previous funding attempt for this " +
              "trade. Your sats are safe — recovery retries automatically. Try " +
              "again in a moment.";
            opts.onPhase({ kind: "lock-failed", error: err });
            return { kind: "lock-failed", error: err };
          }
          if (settle === "cleared-committed") {
            // The crash-window publish actually landed — the trade is
            // already locked with the prior payment. Nothing owed.
            opts.onPhase({ kind: "locked" });
            return { kind: "locked" };
          }
          // Direct-lock shortcut: no new invoice when the wallet already
          // holds the trade amount. Covers (a) a just-re-absorbed prior
          // attempt and (b) the widest crash window — payment landed as
          // BALANCE but the lock never ran (intent-stage entry) — where a
          // re-tap of Fund must not solicit a second payment (review F10).
          const priorIntent = getPendingNativeLock(escrowId);
          const intentCoverable = priorIntent?.stage === "intent";
          if (settle === "reabsorbed" || settle === "cleared-dead-notes" || intentCoverable) {
            const balance = await fedimint.getBalance().catch(() => 0);
            if (opts.signal?.aborted) {
              opts.onPhase({ kind: "aborted" });
              return { kind: "aborted" };
            }
            if (balance >= opts.amountMsats) {
              // Only a CREATED trade is lockable — the settle's fresh
              // loadEscrow refreshed local state, so refuse honestly here
              // instead of letting the Cannot-LOCK swallow fake a success
              // on a cancelled/expired trade (review F8).
              const st = requireClient().getState(escrowId);
              if (st && st.status !== EscrowStatus.CREATED) {
                const err =
                  "This trade is no longer open to fund — your sats are back " +
                  "in your wallet, nothing was sent.";
                opts.onPhase({ kind: "lock-failed", error: err });
                return { kind: "lock-failed", error: err };
              }
              opts.onPhase({ kind: "locking" });
              const locked = await lockAndPublishAction(escrowId, {
                savedHandleId: opts.savedHandleId, paymentDetailsInChat: opts.paymentDetailsInChat,
                selectedItems: opts.selectedItems,
                buyerPubkey: fundingBuyerPubkey,
              });
              // Positive confirmation, not the swallow's word (F8).
              if (locked?.lock?.notesHash) {
                opts.onPhase({ kind: "locked" });
                return { kind: "locked" };
              }
              const err =
                "This trade could no longer be locked — your sats stay in " +
                "your wallet.";
              opts.onPhase({ kind: "lock-failed", error: err });
              return { kind: "lock-failed", error: err };
            }
          }
        } catch (e) {
          // Fail-soft: bridge.lockAndPublish keeps its own settle gate as
          // defense-in-depth, and it fires before any spend.
          console.warn("[chama] pending-lock settle failed (continuing):", e);
        }
      }

      // Desktop/Tauri Fedi-note funding: validate the pasted bearer note
      // against this wallet's federation and the exact trade amount, then
      // publish LOCK under the bridge's durable restash guard. No Lightning
      // invoice or intermediate Chama balance is involved.
      if (opts.fundingMethod === "ecash") {
        const notes = opts.ecashNotes?.trim();
        if (!notes) throw new Error("Paste the ecash note exported by Fedi.");
        if (opts.signal?.aborted) {
          opts.onPhase({ kind: "aborted" });
          return { kind: "aborted" };
        }
        opts.onPhase({ kind: "locking" });
        const expectedNotesHash = await hashNotes(notes);
        const locked = await lockAndPublishWithEcashAction(escrowId, notes, {
          savedHandleId: opts.savedHandleId, paymentDetailsInChat: opts.paymentDetailsInChat,
          selectedItems: opts.selectedItems,
          buyerPubkey: fundingBuyerPubkey,
        });
        if (locked?.lock?.notesHash !== expectedNotesHash) {
          throw new Error(
            "This trade did not confirm the pasted ecash LOCK. The note remains in Chama's recovery stash; do not discard your Fedi export yet."
          );
        }
        opts.onPhase({ kind: "locked" });
        return { kind: "locked" };
      }

      // #37: persist a funding INTENT for the SDK-wallet paths below, before
      // any payment can land. If the app dies mid-funding (payment landed,
      // lock never ran — the widest crash window), the balance stays
      // attributable to THIS trade: the recovery surfaces show "finish
      // locking your trade" instead of the drain banner mis-attributed to an
      // old claim. Best-effort here (nothing spent yet) — the fail-closed
      // probe lives at the spend inside bridge.lockAndPublish.
      if (!isSimModeOn() && !isTestnetMode()) {
        try {
          stashNativeLockIntent({
            escrowId,
            amountMsats: opts.amountMsats,
            federationId: fedimint.getFederationId(),
            lockOpts: {
              savedHandleId: opts.savedHandleId, paymentDetailsInChat: opts.paymentDetailsInChat,
              selectedItems: opts.selectedItems,
              buyerPubkey: fundingBuyerPubkey,
            },
          });
        } catch (e) {
          console.warn("[chama] funding-intent stash failed (continuing):", e);
        }
      }

      if (opts.fundingMethod === "onchain") {
        const meta = buildChamaOperationMeta({
          flow: "fund_receive",
          escrowId,
          amountMsats: opts.amountMsats,
        });
        opts.onPhase({ kind: "creating-onchain-address" });
        const amountSats = Math.floor(opts.amountMsats / 1000);
        const onchainInfo = await fedimint.getOnchainInfo();
        const pegInFeeSats = Math.max(0, Math.trunc(onchainInfo.pegInFeeSats));
        const minimumDepositSats = Math.max(
          1,
          Math.trunc(onchainInfo.minimumDepositSats || pegInFeeSats + 1),
        );
        if (amountSats < minimumDepositSats) {
          throw new Error(
            `Onchain funding requires at least ${minimumDepositSats.toLocaleString()} sats. ` +
            `Use Lightning for smaller trades.`
          );
        }
        // E1.1: the deposit ASK includes the insurance premium so the
        // residue exists after the lock; the shortfall check below stays
        // against the LOCK amount only — a deposit that covers the trade
        // but not the premium still proceeds (premium fails soft, the
        // sweep just finds no residue and retries another day).
        const depositAmountSats = amountSats + pegInFeeSats + Math.floor(premiumMsats / 1000);
        const baselineMsats = await fedimint.getBalance();
        onchainBaselineMsats = baselineMsats;
        await requireBridge().preflightLock(escrowId, { selectedItems: opts.selectedItems, buyerPubkey: fundingBuyerPubkey, savedHandleId: opts.savedHandleId, paymentDetailsInChat: opts.paymentDetailsInChat });
        assertOnchainFundingWindow(requireClient().getState(escrowId)!);
        const deposit = await fedimint.createOnchainDepositAddress(meta);
        if (opts.signal?.aborted) {
          opts.onPhase({ kind: "aborted" });
          return { kind: "aborted" };
        }
        opts.onPhase({
          kind: "onchain-address-created",
          address: deposit.address,
          operationId: deposit.operationId,
          finalityDelay: deposit.finalityDelay,
          pegInFeeSats,
          depositAmountSats,
          minimumDepositSats,
        });
        opts.onPhase({
          kind: "awaiting-onchain-confirmations",
          address: deposit.address,
          operationId: deposit.operationId,
          finalityDelay: deposit.finalityDelay,
          pegInFeeSats,
          depositAmountSats,
          minimumDepositSats,
        });

        let removeAbortListener: (() => void) | undefined;
        const aborted = new Promise<{ kind: "aborted" }>((resolve) => {
          if (!opts.signal) return;
          const listener = () => resolve({ kind: "aborted" });
          opts.signal.addEventListener("abort", listener, { once: true });
          removeAbortListener = () => opts.signal?.removeEventListener("abort", listener);
        });
        const settledDepositPromise = fedimint.awaitOnchainDeposit(deposit.operationId);
        const settled = settledDepositPromise.then(
          (value) => ({ kind: "settled" as const, value }),
          (error) => ({ kind: "error" as const, error }),
        );
        const result = await Promise.race([settled, aborted]);
        if (removeAbortListener) removeAbortListener();
        if (result.kind === "aborted" || opts.signal?.aborted) {
          opts.onPhase({ kind: "aborted" });
          return { kind: "aborted" };
        }
        if (result.kind === "error") {
          throw result.error;
        }
        const settledDeposit = result.value;
        if (
          typeof settledDeposit.amountSats === "number" &&
          settledDeposit.amountSats - pegInFeeSats < amountSats
        ) {
          const netSats = Math.max(0, settledDeposit.amountSats - pegInFeeSats);
          throw new Error(
            `Onchain deposit credited ${netSats.toLocaleString()} sats after federation fee, ` +
            `but this trade needs ${amountSats.toLocaleString()} sats. ` +
            `Send the full ${depositAmountSats.toLocaleString()} sats shown by Chama.`
          );
        }

        opts.onPhase({ kind: "onchain-deposit-confirmed" });

        const requiredBalanceMsats = baselineMsats + Math.floor(opts.amountMsats * 0.9);
        const start = Date.now();
        let balanceReady = false;
        while (Date.now() - start < 120_000) {
          if (opts.signal?.aborted) {
            opts.onPhase({ kind: "aborted" });
            return { kind: "aborted" };
          }
          const balance = await fedimint.getBalance();
          if (balance >= requiredBalanceMsats) {
            balanceReady = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 3_000));
        }
        if (!balanceReady) {
          throw new Error("Onchain deposit was claimed, but Chama balance has not refreshed enough to lock yet. Try again shortly.");
        }

        opts.onPhase({ kind: "locking" });
        // The deposit is already in the wallet: re-check the trade, not the payment details.
        await requireBridge().preflightLock(escrowId, {selectedItems: opts.selectedItems, buyerPubkey: fundingBuyerPubkey, savedHandleId: opts.savedHandleId, paymentDetailsInChat: opts.paymentDetailsInChat, afterSatsMoved: true});
        const locked = await lockAndPublishAction(escrowId, {
          savedHandleId: opts.savedHandleId, paymentDetailsInChat: opts.paymentDetailsInChat,
          selectedItems: opts.selectedItems,
          buyerPubkey: fundingBuyerPubkey,
        });
        if (!locked?.lock?.notesHash) throw new Error("LOCK did not commit");
        opts.onPhase({ kind: "locked" });
        return { kind: "locked" };
      }

      // (Fedi-runtime-without-ecash refusal hoisted above the #37 settle/
      // intent block — see F9.)

      const { runFundAndLock } = await import("../payments/fund-and-lock.js");
      // E1.1: the invoice (and the ≥90% payment-detection threshold) carry
      // amount + premium; the lock spend is decoupled (escrow-bridge
      // recomputes state.amountMsats), so the premium stays behind as the
      // wallet residue the settle-time sweep spends to the arbiter.
      const invoiceJournal = isSimModeOn() ? undefined : createFundingInvoiceJournal({
        escrowId,
        amountMsats: opts.amountMsats + premiumMsats,
        federationId: fedimint.getFederationId() ?? "",
      });
      const result = await runFundAndLock({
        invoiceJournal,
        seatDeadline,
        onPaidLockRefused: amount => recordPaidLockRecovery(escrowId, fedimint.getFederationId() ?? "", amount,
          walletFailureReason()),
        escrowId,
        amountMsats: opts.amountMsats + premiumMsats,
        description: opts.description,
        savedHandleId: opts.savedHandleId, paymentDetailsInChat: opts.paymentDetailsInChat,
        selectedItems: opts.selectedItems,
        getBalance: () => fedimint.getBalance(),
        createFundingInvoice: async (amountMsats, description, onReceiveState, onGateway, expirySeconds) => {
          const fresh = await requireBridge().preflightLock(escrowId, { selectedItems: opts.selectedItems, buyerPubkey: fundingBuyerPubkey, savedHandleId: opts.savedHandleId, paymentDetailsInChat: opts.paymentDetailsInChat });
          const invoiceSeconds = fundingRequestSeconds(expirySeconds, fresh.seatDeadline);
          // Lock Step 2b: the invoice asked for when the Lock hold began, if
          // every term matches (see prepared-funding-invoice.ts). It was never
          // shown; the same seat check below runs before it is.
          const adopted = isSimModeOn() ? null : await adoptPreparedInvoice<LnReceiveStateKind, InvoiceGatewayInfo>(
            preparedTerms(escrowId, fedimint.getFederationId() ?? "", amountMsats, description, opts, fresh.seatDeadline),
            invoiceSeconds, onReceiveState, onGateway,
          );
          if (adopted) perfLockStep("invoice · started during hold");
          const invoice = adopted ?? await createFundingInvoice(
            amountMsats,
            description,
            onReceiveState,
            buildChamaOperationMeta({
              flow: "fund_receive",
              escrowId,
              amountMsats,
            }),
            onGateway,
            invoiceSeconds,
          );
          if (!isSimModeOn() && fresh.seatDeadline !== undefined) {
            // A slow gateway or old sidecar may ignore the requested expiry.
            // Verify the actual BOLT11 before showing it or handing it to NWC.
            invoiceJournal?.record(invoice);
            assertFundingInvoiceWithinSeat(invoice, fresh.seatDeadline);
          }
          return invoice;
        },
        autoPayInvoice: opts.fundingMethod === "nwc"
          ? async (bolt11) => {
              const connectionString = opts.nwcConnectionString?.trim();
              if (!connectionString) throw new Error("Paste an NWC connection");
              await requireBridge().preflightLock(escrowId, {selectedItems: opts.selectedItems, buyerPubkey: fundingBuyerPubkey, savedHandleId: opts.savedHandleId, paymentDetailsInChat: opts.paymentDetailsInChat});
              fundingInvoiceSeconds(seatDeadline);
              await payInvoiceWithNwc(connectionString, bolt11);
            }
          : undefined,
        lockAndPublish: async (id, lockOpts) => {
          // The invoice is paid: re-check the trade, not the payment details.
          await requireBridge().preflightLock(id, { ...lockOpts, buyerPubkey: fundingBuyerPubkey, afterSatsMoved: true });
          const locked = await lockAndPublishAction(id, { ...lockOpts, buyerPubkey: fundingBuyerPubkey });
          if (!locked?.lock?.notesHash) throw new Error("LOCK did not commit");
          return locked;
        },
        onPhase: opts.onPhase,
        signal: opts.signal,
      });
      // #37: a clean "expired" (payment never arrived) or a deliberate
      // user cancel retires the intent record so it can't linger as a
      // false "you were funding when the app closed" story (F3). Entries
      // that advanced to `spent` are untouchable by this path, and an
      // abort that raced a landed payment still surfaces honestly: the
      // balance-gated resume logic only tells the story when the wallet
      // actually holds the amount.
      if (result.kind === "expired" || result.kind === "aborted") {
        try { clearPendingNativeLockIfIntent(escrowId); } catch {}
      }
      return result;
    } catch (e: unknown) {
      let err = errorText(e, "Funding failed");
      if (onchainBaselineMsats !== undefined) {
        const balance = await fedimint.getBalance().catch(() => onchainBaselineMsats!);
        if (balance - onchainBaselineMsats >= opts.amountMsats) err = recordPaidLockRecovery(escrowId, fedimint.getFederationId() ?? "", balance - onchainBaselineMsats, walletFailureReason());
      }
      const storageFailure = fundingStorageFailure(e);
      if (storageFailure) { opts.onPhase(storageFailure); return storageFailure; }
      opts.onPhase({ kind: "lock-failed", error: err });
      return { kind: "lock-failed", error: err };
    } finally {
      // Only clear the ref if THIS run still owns it. In the StrictMode
      // double-mount case, run#1's finally fires AFTER run#2 has
      // already replaced the ref with its own signal — clearing
      // unconditionally would strand run#2 in a state where the UI
      // thinks it's idle while a real fund flow is in progress.
      if (fundingInProgressRef.current === ownSignal) {
        fundingInProgressRef.current = null;
      }
      setState(prev => prev.fundingInProgress
        ? { ...prev, fundingInProgress: false }
        : prev);
    }
  }, [createFundingInvoice, lockAndPublishAction, lockAndPublishWithEcashAction, markFedimintWalletNotReady]);

  // Lock invoice, Step 2b: the Lock hold began. Ask the federation for the
  // funding invoice now, so the sheet can adopt it when the hold completes.
  // Never shown or paid from here (see prepared-funding-invoice.ts): it is
  // only adopted inside runFundAndLock, after the #37 settle and a fresh
  // preflight, at the point a fresh invoice would be created. Any refusal
  // here is silent and changes nothing: the normal path runs as before.
  const prepareFundingInvoiceAction = useCallback(async (
    escrowId: string,
    opts: { amountMsats: number; premiumMsats?: number; description: string; savedHandleId?: string; paymentDetailsInChat?: boolean; selectedItems?: SelectedMenuItem[] },
  ): Promise<void> => {
    // Taken before any await: a release, abandon or adoption meanwhile
    // makes prepareInvoice refuse.
    const ticket = preparationTicket();
    try {
      if (isSimModeOn() || isTestnetMode()) return;
      if (hasFediInternalGenerateEcash() || isFediMiniAppRuntime() || hasFediInternalEcash()) return;
      const fedimint = fedimintRef.current;
      if (!fedimint || !fedimint.isInitialized() || !fedimint.isJoined()) return;
      const inflight = fundingInProgressRef.current;
      if (inflight && !inflight.aborted) return;
      // A prior attempt for this trade is settled by the real flow first;
      // nothing is prepared beside it.
      if (getPendingNativeLock(escrowId)) return;
      const federationId = fedimint.getFederationId();
      if (!federationId) return;
      const amountMsats = opts.amountMsats + fundingPremiumMsats(opts.premiumMsats);
      if (amountMsats < minimumRealFundingMsatsForMethod("lightning")) return;
      const { buyerPubkey, seatDeadline } = await requireBridge().preflightLock(escrowId, {
        selectedItems: opts.selectedItems, savedHandleId: opts.savedHandleId, paymentDetailsInChat: opts.paymentDetailsInChat,
      });
      void buyerPubkey;
      // The hold may have completed while preflight ran: never beside the
      // real flow.
      const running = fundingInProgressRef.current;
      if (running && !running.aborted) return;
      const expirySeconds = fundingRequestSeconds(fundingInvoiceSeconds(seatDeadline, Date.now(), PAYMENT_DEADLINE_SECONDS), seatDeadline);
      const journal = createFundingInvoiceJournal({ escrowId, amountMsats, federationId });
      prepareInvoice<LnReceiveStateKind, InvoiceGatewayInfo>({
        ticket,
        terms: preparedTerms(escrowId, federationId, amountMsats, opts.description, opts, seatDeadline),
        expirySeconds,
        journal,
        create: (onState, onGateway) => createFundingInvoice(
          amountMsats, opts.description, onState,
          buildChamaOperationMeta({ flow: "fund_receive", escrowId, amountMsats }),
          onGateway, expirySeconds,
        ),
      });
    } catch (e) {
      // Not ready to fund (seat, details, storage): the real flow says why.
      console.warn("[chama] lock invoice not prepared during hold:", errorText(e, "not ready"));
    }
  }, [createFundingInvoice]);

  // R3-1b: re-attach to a submitted payout and, if it settled, transition the
  // trade to COMPLETED — on BOTH sides (publishing COMPLETE propagates to the
  // counterparty whose "settling…" resolves). Never re-pays (awaitPayoutOutcome
  // only watches the existing operationId). Used both as the immediate
  // background re-attach after a payout-confirming claim AND on re-opening a
  // trade that's stuck on CLAIMED with a submitted payout (e.g. the seller's
  // refund landed but the app was closed before the watch resolved).
  const reattachPayoutAction = useCallback(async (escrowId: string): Promise<void> => {
    let bridge: EscrowFedimintBridge;
    let client: EscrowClient;
    try {
      bridge = requireBridge();
      client = requireClient();
    } catch {
      return;
    }
    const completeIfClaimed = async () => {
      await publishDeliveredClaim(client, escrowId);
      const st0 = client.getState(escrowId);
      if (st0 && st0.status === EscrowStatus.CLAIMED) {
        try { await client.complete(escrowId); } catch (e) {
          console.debug("[chama] reattach complete failed:", e);
        }
      }
      const st = client.getState(escrowId);
      if (st) updateEscrow(escrowId, st);
    };
    try {
      const rec = getPayoutRecord(escrowId);
      if (!rec) return;
      if (rec.status === "settled") {
        await completeIfClaimed();
        return;
      }
      // V7: intent records (crash before the submitted/settled upgrade) and
      // submitted records that lost their operationId reconcile BY ESCROW —
      // the payment carries chama_escrow_id in the fedimint op log. Never
      // re-pays; only observes. NOTE the fund-safety asymmetry: "none"
      // clears an INTENT (payment provably never dispatched ⇒ RETRY CLAIM
      // goes live) but NOT a submitted record (the gateway accepted a
      // payment — an empty scan is blindness, not proof of absence).
      if (rec.status === "intent" || (rec.status === "submitted" && !rec.operationId)) {
        const sinceMs = rec.createdAt !== undefined
          ? rec.createdAt - PAY_RECONCILE_SINCE_MARGIN_MS
          : undefined;
        const res = await bridge.payOutcomeByEscrow(escrowId, sinceMs);
        if (res.outcome === "settled") {
          markPayoutSettled(escrowId, res.operationId);
          await completeIfClaimed();
          refreshBalanceRef.current?.().catch(() => {});
        } else if (res.outcome === "inflight") {
          // Adopt the live payment's id so future reattaches go direct.
          recordPayoutSubmitted({ escrowId, operationId: res.operationId, amountMsats: rec.amountMsats });
        } else if (
          res.outcome === "refunded" ||
          (res.outcome === "none" && rec.status === "intent")
        ) {
          clearPayoutRecord(escrowId);
        }
        // unknown (or untrusted none): keep the record; retried next sweep.
        return;
      }
      if (rec.status !== "submitted" || !rec.operationId) return;
      const outcome = await bridge.awaitPayoutOutcome(rec.operationId);
      if (outcome === "settled") {
        markPayoutSettled(escrowId, rec.operationId);
        await completeIfClaimed();
        refreshBalanceRef.current?.().catch(() => {});
      } else if (outcome === "refunded") {
        clearPayoutRecord(escrowId);
      }
      // unknown: leave the submitted record for the next tap / re-open.
    } catch (e) {
      console.debug("[chama] reattachPayout failed:", e);
    }
  }, []);

  // v0.3.0 Phase 3: atomic claim-and-payout orchestrator. Composes the
  // existing claimAndRedeemAction with a balance watchdog and outbound
  // payInvoice into a single flow with phase callbacks. The pure
  // orchestrator lives in src/payments/claim-and-payout.ts (testable
  // without React); this binding wires it to the live wallet.
  const claimAndPayoutAction = useCallback(async (
    escrowId: string,
    args: {
      bolt11?: string;
      onchainAddress?: string;
      payoutKind?: "lightning" | "onchain" | "ecash";
      expectedDeltaMsats: number;
      saveAfter: boolean;
      addressUsed?: string;
      onPhase: (phase: import("../payments/claim-and-payout.js").ClaimAndPayoutPhase) => void;
    },
  ): Promise<import("../payments/claim-and-payout.js").ClaimAndPayoutTerminal> => {
    const fedimint = fedimintRef.current;
    if (!fedimint) {
      const err = "Wallet not initialized";
      args.onPhase({ kind: "claim-bridge-threw", error: err });
      return { kind: "claim-bridge-threw", error: err };
    }
    let bridge: EscrowFedimintBridge;
    let client: EscrowClient;
    try {
      bridge = requireBridge();
      client = requireClient();
    } catch (e: any) {
      const err = errorText(e, "Fedimint wallet not ready");
      args.onPhase({ kind: "claim-bridge-threw", error: err });
      return { kind: "claim-bridge-threw", error: err };
    }
    // v0.6.5: mirror the funding-operation gate for the claim sweep.
    // Between claim-redeems and the outbound LN send, the OPFS balance
    // is transiently > 0 with no active trade explaining it. Without
    // this flag the recovery banner would race the very flow that's
    // about to drain the balance. Ref-mirror matches the funding side.
    claimPayoutInProgressRef.current = true;
    setState(prev => prev.claimPayoutInProgress
      ? prev
      : { ...prev, claimPayoutInProgress: true });
    try {
      if (hasFediInternalEcash()) {
        args.onPhase({ kind: "claiming" });
        try {
          await bridge.claimAndReceiveFedi(escrowId, { clearPendingOnRedeem: true, deferClaim: true });
          await publishDeliveredClaim(client, escrowId);
          await client.complete(escrowId);
          refreshBalanceRef.current?.().catch(() => {});
          args.onPhase({ kind: "done" });
          return { kind: "done" };
        } catch (e: any) {
          const msg = errorText(e);
          if (isStaleClaim(msg)) {
            console.debug("[chama] Fedi claim suppressed (stale):", msg);
            args.onPhase({ kind: "done" });
            return { kind: "done" };
          }
          if (e?.code === "FED_PROBE_FAILED" || e?.code === "FED_MISMATCH") {
            args.onPhase({ kind: "claim-bridge-threw", error: msg });
            return { kind: "claim-bridge-threw", error: msg };
          }
          args.onPhase({ kind: "claim-failed", error: msg });
          return { kind: "claim-failed", error: msg };
        }
      }

      const { runClaimAndPayout } = await import("../payments/claim-and-payout.js");
      const onchainAddress = args.onchainAddress?.trim();
      const payoutKind = args.payoutKind ?? (onchainAddress ? "onchain" : "lightning");
      // Persist the exact reconstructed bearer note, prove local credit, then
      // dispatch the payout. CLAIM belongs after delivery, never QR preview
      // or the intermediate wallet credit.

      const persistDirectClaimExport = async (id: string) => {
        const existing = assertEcashExportWritable(id);
        if (existing && (existing.source !== "claim" || existing.escrowId !== id)) {
          throw new Error("A different ecash recovery copy is already pending. Resolve it before claiming.");
        }
        const exported = await bridge.claimAndExportEcash(id, (input) => {
          const current = assertEcashExportWritable(id);
          if (current) {
            if (current.notes !== input.notes || current.amountMsats !== input.amountMsats) {
              throw new Error("A different recovery copy already exists for this claim. No claim was published.");
            }
            return;
          }
          stashEcashExport({
            notes: input.notes,
            amountMsats: input.amountMsats,
            source: "claim",
            escrowId: id,
            claimPublished: false,
          });
          const saved = getEcashExport();
          if (
            saved?.source !== "claim" ||
            saved.escrowId !== id ||
            saved.notes !== input.notes ||
            saved.amountMsats !== input.amountMsats
          ) {
            throw new Error("Chama couldn't verify the ecash recovery copy. No claim was published.");
          }
        }, { deferClaim: true });
        return {
          ...getEcashExport()!,
          notes: exported.notes,
          amountMsats: exported.amountMsats,
          notesHash: exported.notesHash,
        };
      };

      const claimIntoBrowserWalletSafely = async (id: string) => {
        const pending = await persistDirectClaimExport(id);
        stashPendingRedemption({
          escrowId: id,
          oobNotes: pending.notes,
          notesHash: pending.notesHash,
          amountMsats: pending.amountMsats,
        });
        const result = await bridge.reabsorbBearerNotes({
          oobNotes: pending.notes,
          expectedMsats: pending.amountMsats,
          context: "pending-export",
          escrowId: id,
        });
        if (result.outcome === "recovered") {
          markPendingRedemptionCredited(id);
          clearEcashExport();
          await refreshBalanceRef.current?.().catch(() => {});
          return client.getState(id)!;
        }

        const error: any = new Error(
          result.outcome === "consumed-uncredited"
            ? "The federation consumed this claim note but Chama could not prove the wallet credit. The exact note was recorded for recovery; no Lightning payout was attempted."
            : result.outcome === "dead"
              ? "The federation rejected this claim note as no longer spendable. No Lightning payout was attempted."
              : result.outcome === "foreign"
                ? "This claim note belongs to a different federation. Switch to that federation and retry; the recovery copy is still saved."
                : "Chama could not determine whether the claim note reached this wallet. The recovery copy is still saved and no Lightning payout was attempted.",
        );
        error.claimPrepared = true;
        if (result.outcome === "consumed-uncredited") {
          recordConsumedUncreditedNote({
            oobNotes: pending.notes,
            amountMsats: pending.amountMsats,
            reason: result.reason,
            escrowId: id,
          });
          clearEcashExport();
          error.settlementFailed = true;
          error.code = "MINT_REISSUE_FAILED";
        } else if (result.outcome === "dead") {
          markPendingRedemptionsProbedDead(pending.notes, result.reason);
          clearEcashExport();
          error.settlementFailed = true;
          error.code = "MINT_REISSUE_FAILED";
        } else {
          recordBearerProbe(
            pending.notes,
            result.outcome,
            "reason" in result ? result.reason : undefined,
          );
        }
        throw error;
      };
      const result = await runClaimAndPayout({
        escrowId,
        bolt11: args.bolt11 ?? "onchain-payout",
        expectedDeltaMsats: args.expectedDeltaMsats,
        saveAfter: args.saveAfter,
        addressUsed: args.addressUsed,
        payoutKind,
        claimAlreadyPublished: client.getState(escrowId)?.status === EscrowStatus.CLAIMED,
        getBalance: () => fedimint.getBalance(),
        // Production claim+payout uses the raw bridge claim, not
        // claimAndRedeemAction, because claimAndRedeemAction emits the
        // legacy success progress that auto-publishes COMPLETE. COMPLETE
        // belongs after the balance-confirming watchdog below, not merely
        // after redeemEcash returns.
        claimAndRedeem: async (id: string) => {
          try {
            return !isNativeBridgeModeOn() && (payoutKind === "lightning" || payoutKind === "onchain")
              ? await claimIntoBrowserWalletSafely(id)
              : await bridge.claimAndRedeem(id, { clearPendingOnRedeem: false, deferClaim: true });
          } catch (e: any) {
            const msg = errorText(e);
            if (isStaleClaim(msg)) {
              console.debug("[chama] Claim suppressed (stale):", msg);
              return client.getState(id)!;
            }
            throw e;
          }
        },
        claimAndExportEcash: payoutKind === "ecash"
          ? async (id: string) => {
              const exported = await persistDirectClaimExport(id);
              return { notes: exported.notes, amountMsats: exported.amountMsats };
            }
          : undefined,
        completeClaim: async (id: string) => {
          await publishDeliveredClaim(client, id);
          await client.complete(id);
        },
        clearPendingRedemption,
        markPendingRedemptionCredited,
        payInvoice: async (bolt11: string) => {
          const operationId = await bridge.payInvoice(
            bolt11,
            buildChamaOperationMeta({
              flow: "claim_payout",
              escrowId,
              amountMsats: args.expectedDeltaMsats,
            }),
          );
          refreshBalanceRef.current?.().catch(() => {});
          return operationId;
        },
        // 3.5.1 payout double-pay guard. The journal is user-scoped
        // localStorage (payments/payout-journal.ts); awaitPayoutOutcome
        // re-attaches to a submitted payout's operationId via the bridge.
        getPayoutRecord,
        recordPayoutIntent,
        recordPayoutSubmitted,
        markPayoutSettled,
        clearPayoutRecord,
        assertPayoutJournalWritable,
        assertPayoutJournalReadable,
        awaitPayoutOutcome: (operationId: string) =>
          bridge.awaitPayoutOutcome(operationId),
        // V7 reconcile-by-escrow. Sim's mocked pay auto-settles and stamps
        // no op log — "none" is the truthful sim answer (an intent there can
        // never mask a real payment), keeping sim retries unstranded.
        payOutcomeByEscrow: async (id: string, sinceMs?: number) =>
          isSimModeOn()
            ? { outcome: "none" as const }
            : bridge.payOutcomeByEscrow(id, sinceMs),
        payOnchain: async (grossAmountSats: number) => {
          if (!onchainAddress) throw new Error("Paste a bitcoin onchain address");
          let sendSats = grossAmountSats;
          let fees = await bridge.getOnchainWithdrawFees(onchainAddress, sendSats);
          sendSats = grossAmountSats - fees.feesSats;
          if (sendSats <= 0) {
            throw new Error("Onchain network fee exceeds this claim amount. Use Lightning for this payout.");
          }
          fees = await bridge.getOnchainWithdrawFees(onchainAddress, sendSats);
          sendSats = grossAmountSats - fees.feesSats;
          if (sendSats <= 0) {
            throw new Error("Onchain network fee exceeds this claim amount. Use Lightning for this payout.");
          }
          await bridge.withdrawOnchain(
            onchainAddress,
            sendSats,
            buildChamaOperationMeta({
              flow: "claim_payout",
              escrowId,
              amountMsats: args.expectedDeltaMsats,
            }),
          );
          refreshBalanceRef.current?.().catch(() => {});
        },
        prepareEcashExport: payoutKind === "ecash"
          ? () => {
              const pending = assertEcashExportWritable(escrowId);
              return pending
                ? { notes: pending.notes, amountMsats: pending.amountMsats }
                : null;
            }
          : undefined,
        exportEcash: payoutKind === "ecash"
          ? async (amountMsats: number) => {
              const notes = await bridge.spendNotesForExport(
                amountMsats,
                buildChamaOperationMeta({
                  flow: "claim_payout",
                  escrowId,
                  amountMsats,
                }),
              );
              // The fresh note is the payout now. Persist it before returning
              // to React so a close/crash can only lead to resume, never loss.
              try {
                stashEcashExport({
                  notes,
                  amountMsats,
                  source: "claim",
                  escrowId,
                });
              } catch (stashError) {
                // Fail safe: never hand an unstashed bearer note to the UI.
                // Reabsorb it immediately; the export's 14-day try_cancel is
                // the final backstop if this recovery call is interrupted.
                try {
                  await bridge.redeemEcash(
                    notes,
                    buildChamaOperationMeta({
                      flow: "claim_payout",
                      escrowId,
                      amountMsats,
                      reason: "ecash-export-stash-failed-reabsorb",
                    }),
                  );
                } catch (redeemError) {
                  console.error("[chama] unstashed claim export reabsorb failed; auto-refund remains armed:", redeemError);
                }
                throw new Error(
                  "Chama couldn't save the ecash recovery copy, so the export was canceled. Your sats stay in Chama (or auto-refund after the export timeout). Try again after freeing device storage.",
                  { cause: stashError },
                );
              }
              refreshBalanceRef.current?.().catch(() => {});
              return { notes, amountMsats };
            }
          : undefined,
        addOrTouchLightningHandle: addOrTouchPayoutDestination,
        onPhase: args.onPhase,
      });
      if (result.kind === "payout-confirming") {
        // 3.5.1 (a) / R3-1b: the payout was submitted but its watch window
        // closed before settlement. Re-attach ONCE in the background (never
        // re-pays) so a slow HTLC that lands flips the trade to COMPLETED on
        // its own — on both sides — instead of stranding either party.
        void reattachPayoutAction(escrowId);
      }
      return result;
    } finally {
      claimPayoutInProgressRef.current = false;
      setState(prev => prev.claimPayoutInProgress
        ? { ...prev, claimPayoutInProgress: false }
        : prev);
    }
  }, []);

  const confirmClaimEcashExportAction = useCallback(async (escrowId: string): Promise<void> => {
    const pending = getEcashExport();
    const hasClaimExport = pending?.source === "claim" && pending.escrowId === escrowId;
    if (!hasClaimExport) {
      throw new Error("This claim's pending ecash recovery copy was not found. Nothing was cleared.");
    }
    const client = requireClient();
    // Confirmation is the delivery boundary. Keep the recovery record if
    // publication fails so a retry can finish without creating another note.
    await publishDeliveredClaim(client, escrowId);
    markClaimEcashExportPublished(escrowId);
    try {
      await client.complete(escrowId);
      const st = client.getState(escrowId);
      if (st) updateEscrow(escrowId, st);
    } catch (e) {
      // Same policy as Lightning/onchain after the user is made whole: relay
      // COMPLETE is advisory and can reconcile later; it must not retain a
      // bearer note the user explicitly confirmed importing.
      console.warn("[chama] ecash claim COMPLETE publish failed after user confirmation:", e);
    }
    clearEcashExport();
    clearPendingRedemption(escrowId);
  }, []);

  const watchBondOnchainCredit = (operationId: string, bondId?: string) => {
    const fedimint = fedimintRef.current;
    if (!fedimint || !operationId) return;
    void fedimint.awaitOnchainDeposit(operationId)
      .then(() => {
        // The peg-in confirmed and the ecash is now spendable — stamp the record
        // so the ceremony flips from "on their way" to "landed" (durable across
        // reloads; the balance refresh reflects the new sats).
        if (bondId) {
          const rec = getCommitmentBond(bondId);
          if (rec && !rec.creditConfirmedAt) {
            upsertCommitmentBond({ ...rec, creditConfirmedAt: Date.now() });
          }
        }
        return refreshBalanceRef.current?.();
      })
      .catch((error) => {
        console.warn("[chama] bond onchain credit watcher failed:", error);
      });
  };

  // ── Arbiter premium (task #53 E1) ─────────────────────────────────────
  // Payer side: spend a whole-sat OOB note (14-day try_cancel horizon —
  // an absent arbiter auto-refunds us) and publish it as kind 38113 on
  // the trade's channel, encrypted to the arbiter. Fund-safety mirrors
  // V7: the "sending" intent is written BEFORE the spend, so a crash in
  // the spend→publish gap blocks a re-spend (the stranded note refunds
  // itself); only a spend that never happened clears the intent.
  const payArbiterPremiumAction = async (escrowId: string): Promise<void> => {
    if (isSimModeOn() || isTestnetMode()) return;
    const fedimint = fedimintRef.current;
    if (!fedimint) return;
    let client: EscrowClient;
    try { client = requireClient(); } catch { return; }
    const state = client.getState(escrowId);
    if (!state || state.status !== EscrowStatus.COMPLETED) return;
    let pubkey: string;
    try { pubkey = await client.getPubkey(); } catch { return; }
    const decision = computeArbiterPremium(state, pubkey);
    if (!decision.payable) return;
    // A successful mint reissue is only the inbound half of a claim. Until
    // its outbound payout is confirmed, those sats belong to that claimant
    // and are unavailable to unrelated premium sweeps.
    const reservedClaimMsats = listPendingRedemptions()
      // Reserve plain in-flight entries too. That makes a failed creditedAt
      // metadata write fail safe (premium deferred), not fail open (claimant
      // funds spendable). Archived user-reconciled entries are the only ones
      // that no longer represent an active local obligation.
      .filter((entry) => !entry.resolvedAt)
      .reduce((sum, entry) => sum + entry.amountMsats, 0);
    if (reservedClaimMsats > 0) {
      let balanceMsats = 0;
      try { balanceMsats = await fedimint.getBalance(); } catch { return; }
      if (balanceMsats - reservedClaimMsats < decision.amountMsats) {
        console.info(
          `[chama] arbiter premium deferred: ${reservedClaimMsats} msats reserved for unfinished claim payouts`,
        );
        return;
      }
    }
    // Durable idempotence + the decline preference: any record blocks.
    if (hasPremiumOutboxRecord(escrowId)) return;
    // CROSS-DEVICE idempotence. The outbox above is this device's
    // localStorage; the premium is owed once per identity per trade. Another
    // device (APK / another origin / a re-install) with an empty outbox would
    // otherwise spend a second note on a trade already paid — field-confirmed
    // as 6 duplicate notes across 4 trades. The trade's own chain carries
    // every 38113, so a note authored by me is proof I already paid; backfill
    // the local record so this device stops asking and the toggle reads
    // "Insurance sent". (A genuine same-second race between two devices can
    // still double-pay; the realistic case — devices opened hours or days
    // apart — is fully covered.)
    if (hasOwnPremiumNote(state, pubkey)) {
      recordPremiumPaid(escrowId, decision.amountMsats);
      return;
    }
    const premiumSpentAtMs = Date.now();
    recordPremiumSending(escrowId, decision.amountMsats);
    let spent: { oobNotes: string; operationId?: string };
    try {
      spent = await fedimint.spendNotesWithHorizon(
        decision.amountMsats,
        PREMIUM_SPEND_TRY_CANCEL_SECS,
        buildChamaOperationMeta({
          flow: "arbiter-premium",
          escrowId,
          amountMsats: decision.amountMsats,
        }),
      );
    } catch (e) {
      // No money moved — clear the intent so a later sweep can retry.
      clearPremiumSending(escrowId);
      console.warn("[chama] arbiter premium: spend failed:", e);
      return;
    }
    try {
      const custodyDurability = await client.sendPremium(escrowId, {
        amountSats: decision.amountSats,
        oobNotes: spent.oobNotes,
        federationId: fedimint.getFederationId() ?? undefined,
        noteKind: "ambient",
        spentAt: Math.floor(premiumSpentAtMs / 1000),
        liveUntil: Math.floor(premiumSpentAtMs / 1000) + PREMIUM_SPEND_TRY_CANCEL_SECS,
        operationId: spent.operationId,
      });
      if (custodyDurability === "acknowledged") {
        recordPremiumPaid(escrowId, decision.amountMsats, spent.operationId);
      }
    } catch (e) {
      // Spent but unpublished: KEEP the "sending" record (re-spend guard);
      // the note auto-refunds to us at the horizon. Never re-pay here.
      console.warn("[chama] arbiter premium: publish failed (note auto-refunds):", e);
      return;
    }
    refreshBalanceRef.current?.().catch(() => {});
  };

  // Arbiter side: scan the trade's premium notes for ones addressed to me
  // that the ledger hasn't settled, decrypt, redeem, record. A redeem
  // failure bumps an attempt counter (capped — a note the payer's horizon
  // already refunded must not be retried forever).
  const redeemArbiterPremiumsAction = async (escrowId: string): Promise<void> => {
    if (signerRef.current?.requiresUserAction) return;
    if (isSimModeOn() || isTestnetMode()) return;
    const fedimint = fedimintRef.current;
    if (!fedimint) return;
    let client: EscrowClient;
    try { client = requireClient(); } catch { return; }
    const state = client.getState(escrowId);
    if (!state) return;
    let pubkey: string;
    try { pubkey = await client.getPubkey(); } catch { return; }
    const arbiter = state.participants[Role.ARBITER];
    if (!arbiter || arbiter.toLowerCase() !== pubkey.toLowerCase()) return;
    let redeemedAny = false;
    for (const ev of state.premiumNotes ?? []) {
      if (isEarningSettled(ev.raw.id)) continue;
      const body = await client.decryptPremiumBody(ev);
      const base = {
        eventId: ev.raw.id,
        escrowId,
        payer: ev.raw.pubkey,
        noteKind: ev.payload.noteKind,
      };
      if (!body || body.escrowId !== escrowId) {
        // Not for me / malformed — count toward give-up so it stops retrying.
        recordEarningAttemptFailed({ ...base, amountMsats: 0, lastError: "Premium envelope could not be decrypted or was malformed" });
        continue;
      }
      const amountMsats = Math.floor(body.amountSats) * 1000;
      const currentFed = fedimint.getFederationId();
      if (body.federationId && currentFed && body.federationId !== currentFed) {
        // Federation-bound bearer ecash cannot redeem in another mint. Do not
        // burn one of the finite retry attempts: the federation-keyed App
        // latch retries as soon as the arbiter switches to the right wallet.
        console.warn(`[chama] arbiter premium: waiting for federation ${body.federationId}; current wallet is ${currentFed}`);
        continue;
      }
      try {
        await fedimint.redeemWithRetry(body.oobNotes);
        recordEarningRedeemed({ ...base, amountMsats });
        redeemedAny = true;
      } catch (e) {
        const lastError = e instanceof Error ? e.message : String(e);
        recordEarningAttemptFailed({ ...base, amountMsats, lastError: lastError.slice(0, 500) });
        console.warn("[chama] arbiter premium: redeem failed:", e);
      }
    }
    if (redeemedAny) {
      setState(prev => ({ ...prev, earningsRevision: prev.earningsRevision + 1 }));
      refreshBalanceRef.current?.().catch(() => {});
      // Publish the newly redeemed receipt and opportunistically backfill any
      // pre-v5.4 local records. Never block redemption success on relay health.
      void syncArbiterEarnings(client)
        .then(() => setState(prev => ({ ...prev, earningsRevision: prev.earningsRevision + 1 })))
        .catch(() => {});
    }
  };

  // Task #62 arbiter redeem-probe. The App redeem sweep only walks LOADED
  // trades; a settled trade is unwatched (its live sub is gone) and
  // discovery skips it ("settled — nothing to heal"), so a 38113 published
  // AFTER settlement never reaches a passive arbiter's state. This probes
  // relays directly for premiums #p-tagged to me, loadEscrow's the trades
  // whose notes we don't hold (the #d re-fetch merges the 38113 into
  // premiumNotes), then redeems. Fail-soft everywhere — a probe must never
  // surface an error.
  const probeArbiterPremiumsAction = async (): Promise<void> => {
    if (signerRef.current?.requiresUserAction) return;
    if (isSimModeOn() || isTestnetMode()) return;
    const client = clientRef.current;
    if (!client) return;
    let pubkey: string;
    try { pubkey = await client.getPubkey(); } catch { return; }
    let events: { id: string; created_at: number; tags: string[][] }[];
    try {
      events = await client.queryOnce(
        { kinds: [EscrowEventKind.PREMIUM], "#p": [pubkey] } as any,
        8_000,
      );
    } catch { return; }
    if (events.length === 0) return;
    const targets = selectPremiumProbeLoads(events, {
      isSettled: isEarningSettled,
      isNoteLoaded: (escrowId, eventId) =>
        (client.getState(escrowId)?.premiumNotes ?? []).some((n) => n.raw.id === eventId),
    });
    for (const id of targets) {
      try {
        // loadEscrow merges + replays the full chain (partial-replay-safe)
        // and fires onStateUpdate, so the trade also lands in the App map.
        const loaded = await client.loadEscrow(id);
        if (!loaded) continue;
        await redeemArbiterPremiumsAction(id);
      } catch (e) {
        console.warn(`[chama] arbiter premium probe: ${id} load/redeem failed:`, e);
      }
    }
  };

  // ── Return ──────────────────────────────────────────────────────────────

  const exportActiveRecoveryKey = useCallback(async () => {
    const signer = signerRef.current;
    if (!signer?.exportRecoveryKey) return null;
    return signer.exportRecoveryKey();
  }, []);

  const inspectFederation = useCallback(async (invite: string) => {
    if (fedimintRef.current) return fedimintRef.current.inspectFederation(invite);
    const { previewPublicFederation } = await import("../fedimint/sdk-adapter.js");
    return previewPublicFederation(invite);
  }, []);
  const actions: UseEscrowActions = {
    inspectFederation,
    dismissSeedRecovery,
    unlockSeedBackup,
    exportActiveRecoveryKey,
    connect,
    disconnect,
    recoverRelays,
    createEscrow: (...args) => signerAction("listing", () => createEscrow(...args)),
    createChamaShare: async (parentId) => {
      if (!(await ensureRelayReady())) throw new Error(translate(getCurrentLang(), "circle.relayUnavailable"));
      const result = await requireClient().createChamaShare(parentId);
      saveEscrowId(result.escrowId, stateRef.current?.pubkey ?? null);
      updateEscrow(result.escrowId, result.state);
      return result;
    },
    loadCircle: async (parentId) => {
      const client = requireClient();
      const parent = await client.loadEscrow(parentId, { userAction: true });
      if (!parent || parent.category !== "chama") throw new Error(translate(getCurrentLang(), "circle.notFound"));
      client.watchChildren(parentId);
      await client.loadChildren(parentId, true);
    },
    joinEscrow,
    renewListing,
    editListing,
    startNextTranche,
    startEcashSlicePlan,
    myEscrowKey,
    onchainFundingPlan,
    prepareOnchainFunding,
    refundOnchainEscrow,
    onchainRefundAvailable,
    checkOnchainFunding,
    publishOnchainLock,
    fetchPublicConduct,
    requestStalledOnchainPayout,
    prepareOnchainSettlement,
    checkOnchainSettlement,
    signOnchainSettlement,
    finalizeOnchainSettlement,
    scanMyOnchainPayouts,
    readHeldLeftovers,
    sweepOnchainPayout,
    repostRecurringCbp,
    lockAndPublish: (...args) => signerAction("lock", () => lockAndPublishAction(...args)),
    vote: (...args) => signerAction("vote", () => voteAction(...args)),
    releasePeriod: async (escrowId: string, periodIndex: number) => {
      if (!clientRef.current) throw new Error("Not connected");
      const newState = await clientRef.current.releasePeriod(escrowId, periodIndex);
      updateEscrow(escrowId, newState);
      return newState;
    },
    claimAndRedeem: (...args) => signerAction("claim", () => claimAndRedeemAction(...args)),
    claimAndPayout: (...args) => signerAction("claim", () => claimAndPayoutAction(...args)),
    confirmClaimEcashExport: confirmClaimEcashExportAction,
    reattachPayout: reattachPayoutAction,
    payArbiterPremium: payArbiterPremiumAction,
    redeemArbiterPremiums: redeemArbiterPremiumsAction,
    probeArbiterPremiums: probeArbiterPremiumsAction,
    sendChat,
    cancel: (...args) => signerAction("cancel", () => cancelAction(...args)),
    loadEscrow,
    getLoadFailure,
    sawSandboxTrade: (escrowId: string) => clientRef.current?.sawSandboxTrade(escrowId) ?? false,
    rebroadcastEscrow,
    refreshMyTrades,
    probeFetchById,
    forgetEscrow,
    purchaseFromListing,
    fetchNostrProfiles,
    publishProfileName,
    publishProfileAvatar,
    vibrate,
    initFedimint: (...args) => signerAction("wallet", () => initFedimint(...args)),
    setCustomInvite,
    createFundingInvoice,
    fundAndLock: fundAndLockAction,
    prepareFundingInvoice: prepareFundingInvoiceAction,
    abandonPreparedFundingInvoice: abandonPreparedInvoice,
    releasePreparedFundingInvoice: releasePreparedInvoice,
    payInvoice: async (bolt11: string, meta?: ChamaOperationMeta) => {
      const bridge = requireBridge();
      // R3-1: surface the operationId so the recovery payout can journal it
      // (same double-pay guard as the claim path).
      const operationId = await bridge.payInvoice(bolt11, meta);
      refreshBalanceRef.current?.().catch(() => {});
      return operationId;
    },
    awaitPayoutOutcome: async (operationId: string) => {
      const bridge = requireBridge();
      return bridge.awaitPayoutOutcome(operationId);
    },
    refreshCommunityRoster: async (community: string) => {
      const client = clientRef.current;
      if (!client || !community) return;
      const entry = getCommunityBySlug(community);
      const authority = resolveRosterAuthority({
        stewardPubkey: entry?.stewardPubkey ?? null,
        creatorPubkey: entry?.creatorPubkey ?? null,
      });
      if (authority.length === 0) return;
      await fetchAndCacheCommunityRoster({
        community,
        authority,
        query: (filter, timeoutMs) => client.queryOnce(filter as any, timeoutMs),
      });
    },
    publishCommunityRoster: async (community: string, arbiters: string[]) => {
      const client = clientRef.current;
      const signer = signerRef.current;
      if (!client || !signer) throw new Error("Not connected");
      const unsigned = buildArbiterRosterEvent({ community, arbiters });
      const signed = await signer.signEvent(unsigned as any);
      await client.publishRaw(signed);
      writeCachedRosterEvent(community, signed);
    },
    applyAsArbiter: async (community: string, statement: string) => {
      const client = clientRef.current;
      const signer = signerRef.current;
      if (!client || !signer) throw new Error("Not connected");
      const unsigned = buildArbiterApplicationEvent({ community, statement });
      const signed = await signer.signEvent(unsigned as any);
      await client.publishRaw(signed);
    },
    createCommitmentBond: async ({ amountSats, termBlocks }) => {
      const client = clientRef.current;
      const signer = signerRef.current;
      if (!client || !signer) throw new Error("Not connected");
      if (typeof amountSats !== "bigint" || amountSats <= 0n) throw new Error("Bond amount must be a positive number of sats");
      if (!Number.isInteger(termBlocks) || termBlocks <= 0) throw new Error("Term must be a positive number of blocks");
      if (termBlocks < MIN_COMMITMENT_TERM_BLOCKS) {
        // A shorter term can END before funding confirms — a "locked" bond that is
        // already reclaimable is zero commitment signal (and very confusing).
        throw new Error(`Term too short — a bond must lock for at least ${MIN_COMMITMENT_TERM_BLOCKS} blocks.`);
      }
      // The bond key is BIP86-derived from the same Nostr-backed seed (a distinct path,
      // no key reuse), so the arbiter alone controls it — no cabinet, no custody.
      const words = await readSeed(client, signer);
      // ⭐ A FRESH derivation index per bond → a unique key → a unique address, even at
      // the same term. No two bonds ever share an address (no commingled UTXOs, better
      // privacy). Index = highest existing + 1 (legacy single-key bonds count as 0).
      const keyIndex = listCommitmentBonds().reduce((m, b) => Math.max(m, b.keyIndex ?? 0), -1) + 1;
      const { xonly } = deriveBondSigningKey(words.join(" "), { network: BOND_NETWORK, index: keyIndex });
      const tip = await esploraTipHeight(esploraFetcher(defaultEsploraBase(BOND_NETWORK), { network: BOND_NETWORK }));
      const lockUntil = tip + termBlocks;
      const bond = buildCommitmentBond(xonly, lockUntil, BOND_NETWORK);
      const bondId = newBondId();
      upsertCommitmentBond({ bondId, bond, amountSats, phase: "created", keyIndex, createdAt: Math.floor(Date.now() / 1000) });
      return { bondId, address: bond.address, lockUntil, amountSats, tipAtCreate: tip };
    },
    checkCommitmentFunding: async (bondId: string) => {
      const rec = getCommitmentBond(bondId);
      if (!rec) throw new Error("Unknown bond — post it first.");
      if (rec.phase === "reclaimed") return { locked: true, txid: rec.utxos?.[0]?.txid, lockedSats: rec.amountSats, deposits: rec.utxos?.length ?? 0 };
      // Re-scan on EVERY call — never early-return on a cached UTXO. A second deposit
      // that confirms after the first check must still be recorded, or the reclaim
      // sweep would strand it at the address. Accept ANY confirmed deposit(s) (the
      // arbiter's own sats, their own address — more is a bigger bond). Union
      // chain ∪ cache so one flaky read off a load-balanced Esplora node can't drop
      // an already-recorded deposit.
      const found = await findBondFundingUtxos({
        address: rec.bond.address,
        fetchJson: esploraFetcher(defaultEsploraBase(BOND_NETWORK), { network: BOND_NETWORK }),
        minConfs: defaultMinConfs(BOND_NETWORK),
      });
      const merged = new Map<string, { txid: string; index: number; amountSats: bigint }>();
      for (const u of rec.utxos ?? []) merged.set(`${u.txid}:${u.index}`, u);
      for (const f of found) merged.set(`${f.utxo.txid}:${f.utxo.index}`, f.utxo);
      if (merged.size === 0) return { locked: false };
      const utxos = [...merged.values()];
      const total = utxos.reduce((s, u) => s + u.amountSats, 0n);
      const locked = upsertCommitmentBond({ ...rec, phase: "locked", utxos, amountSats: total });
      return { locked: true, txid: locked.utxos?.[0]?.txid, lockedSats: total, deposits: utxos.length, chainConfirmed: found.length > 0 };
    },
    getCommitmentReclaimQuote: async (bondId: string) => {
      const rec = getCommitmentBond(bondId);
      const fedimint = fedimintRef.current;
      if (!rec || !fedimint?.isInitialized() || !fedimint.isJoined()) return null;
      const info = await fedimint.getOnchainInfo();
      const utxos = rec.utxos ?? [];
      if (utxos.length === 0) return null;
      const fetchJson = esploraFetcher(defaultEsploraBase(BOND_NETWORK), { network: BOND_NETWORK });
      const rate = await esploraRecommendedFeeRate(fetchJson, { floorPerVb: DEFAULT_RECLAIM_FEE_RATE });
      const minerFeeSats = estimateReclaimFeeSats(rec.bond, utxos.length, rate);
      const total = utxos.reduce((sum, u) => sum + u.amountSats, 0n);
      return {
        finalityDelay: Math.max(0, Math.trunc(info.finalityDelay)),
        minimumDepositSats: Math.max(0, Math.trunc(info.minimumDepositSats)),
        pegInFeeSats: Math.max(0, Math.trunc(info.pegInFeeSats)),
        minerFeeSats,
        estimatedNetSats: total - minerFeeSats - BigInt(Math.max(0, Math.trunc(info.pegInFeeSats))),
      };
    },
    renewCommitmentBond: async (bondId: string, termBlocks: number) => {
      const old = getCommitmentBond(bondId);
      if (!old) throw new Error("Unknown bond.");
      if (old.phase !== "locked") throw new Error("Only a funded bond can be renewed.");
      if (!Number.isInteger(termBlocks) || termBlocks < MIN_COMMITMENT_TERM_BLOCKS) {
        throw new Error(`A renewed bond must lock for at least ${MIN_COMMITMENT_TERM_BLOCKS} blocks.`);
      }
      // Idempotent resume: the raw transaction is journaled before its first
      // broadcast. A double tap or restart re-broadcasts the same transaction.
      if (old.renewalToBondId) {
        const next = getCommitmentBond(old.renewalToBondId);
        if (!next?.renewalRawTx) throw new Error("Renewal journal is incomplete; no sats were moved.");
        let txid = next.renewalTxid;
        if (!txid) {
          try { txid = await esploraBroadcast(defaultEsploraBase(BOND_NETWORK), next.renewalRawTx); }
          catch (error: any) {
            if (!/missingorspent|already.*(mempool|chain|known)|txn-already/i.test(error?.message ?? "")) throw error;
            const first = old.utxos?.[0];
            const out = first ? await esploraOutspend(esploraFetcher(defaultEsploraBase(BOND_NETWORK), { network: BOND_NETWORK }), first.txid, first.index).catch(() => null) : null;
            if (!out?.spent || !out.txid) throw error;
            txid = out.txid;
          }
        }
        if (txid !== next.renewalTxid) {
          upsertCommitmentBond({ ...next, renewalTxid: txid, renewalBroadcastAt: Date.now() });
          upsertCommitmentBond({ ...old, renewalTxid: txid, renewalBroadcastAt: Date.now() });
        }
        return { bondId: next.bondId, txid, amountSats: next.amountSats, feeSats: next.renewalFeeSats ?? 0n, lockUntil: next.bond.lockUntil, pending: next.phase !== "locked" };
      }
      const client = clientRef.current;
      const signer = signerRef.current;
      if (!client || !signer) throw new Error("Reconnect to renew — your bond remains safe on-chain.");
      const base = defaultEsploraBase(BOND_NETWORK);
      const fetchJson = esploraFetcher(base);
      const tip = await esploraTipHeight(fetchJson);
      if (tip < old.bond.lockUntil) throw new Error(`This bond unlocks at block ${old.bond.lockUntil}; it cannot renew before then.`);
      const fresh = await findBondFundingUtxos({ address: old.bond.address, fetchJson, minConfs: defaultMinConfs(BOND_NETWORK) });
      const utxos = fresh.map((f) => f.utxo);
      if (utxos.length === 0) {
        const cached = old.utxos ?? [];
        const out = cached[0] ? await esploraOutspend(fetchJson, cached[0].txid, cached[0].index).catch(() => null) : null;
        if (out?.spent && out.txid) throw new Error(`This bond was already spent in ${out.txid}; it cannot be renewed.`);
        throw new Error("No unspent bond output was found. Nothing was broadcast.");
      }
      const words = await readExistingSeed(client, signer, true);
      const oldKey = deriveBondSigningKey(words.join(" "), { network: BOND_NETWORK, index: old.keyIndex ?? 0 });
      if (!oldKey.xonly.every((b, i) => b === old.bond.ownerXonly[i])) throw new Error("Bond key mismatch — renewal refused.");
      const keyIndex = listCommitmentBonds().reduce((m, b) => Math.max(m, b.keyIndex ?? 0), -1) + 1;
      const nextKey = deriveBondSigningKey(words.join(" "), { network: BOND_NETWORK, index: keyIndex });
      const lockUntil = tip + termBlocks;
      const nextBond = buildCommitmentBond(nextKey.xonly, lockUntil, BOND_NETWORK);
      const feeRate = await esploraRecommendedFeeRate(fetchJson, { floorPerVb: DEFAULT_RECLAIM_FEE_RATE });
      const feeSats = estimateReclaimFeeSats(old.bond, utxos.length, feeRate);
      const total = utxos.reduce((sum, u) => sum + u.amountSats, 0n);
      const amountSats = total - feeSats;
      const rawTx = buildBondRolloverTx({ oldBond: old.bond, newBond: nextBond, utxos, oldOwnerPriv: oldKey.priv, feeSats, currentHeight: tip, network: BOND_NETWORK });
      const nextBondId = newBondId();
      const createdAt = Math.floor(Date.now() / 1000);
      upsertCommitmentBond({
        bondId: nextBondId, bond: nextBond, amountSats, phase: "created", keyIndex,
        renewedFromBondId: old.bondId, renewalRawTx: rawTx, renewalFeeSats: feeSats, createdAt,
      });
      upsertCommitmentBond({ ...old, renewalToBondId: nextBondId, renewalRawTx: rawTx, renewalFeeSats: feeSats });
      let txid: string;
      try {
        txid = await esploraBroadcast(base, rawTx);
      } catch (error: any) {
        const msg = error?.message ?? "";
        if (/missingorspent|already.*(mempool|chain|known)|txn-already/i.test(msg)) {
          const out = await esploraOutspend(fetchJson, utxos[0].txid, utxos[0].index).catch(() => null);
          if (!out?.spent || !out.txid) throw error;
          txid = out.txid;
        } else throw error;
      }
      const broadcastAt = Date.now();
      const next = getCommitmentBond(nextBondId)!;
      upsertCommitmentBond({ ...next, renewalTxid: txid, renewalBroadcastAt: broadcastAt });
      upsertCommitmentBond({ ...old, renewalToBondId: nextBondId, renewalTxid: txid, renewalBroadcastAt: broadcastAt });
      return { bondId: nextBondId, txid, amountSats, feeSats, lockUntil, pending: true };
    },
    reclaimCommitmentBond: async (bondId: string, destinationChoice: ReclaimDestinationChoice = { kind: "chama" }) => {
      const rec = getCommitmentBond(bondId);
      if (!rec) throw new Error("Unknown bond.");
      if (rec.phase === "reclaimed" && rec.reclaimTxid) {
        if (rec.creditOperationId) watchBondOnchainCredit(rec.creditOperationId, bondId);
        return {
          txid: rec.reclaimTxid,
          alreadyReclaimed: true,
          creditedToChama: !!rec.creditTxid,
          ...(rec.creditOperationId ? { creditOperationId: rec.creditOperationId } : {}),
          ...(rec.reclaimDestination ? { reclaimDestination: rec.reclaimDestination, destinationAddress: rec.reclaimDestination.address } : {}),
          ...(rec.reclaimDestination?.actual === "bond-key" ? { returnAddress: rec.reclaimDestination.address } : {}),
        };
      }
      const client = clientRef.current;
      const signer = signerRef.current;
      if (!client || !signer) throw new Error("Reconnect to reclaim — your bonded sats are safe on-chain either way.");
      const base = defaultEsploraBase(BOND_NETWORK);
      const fetchJson = esploraFetcher(base);
      // ⭐ Sweep what the CHAIN says is at the address, not the local cache — a deposit
      // that confirmed after the last funding check (or was recorded on another device)
      // must not be stranded. A failed fresh read keeps claim closed.
      const cached = rec.utxos ?? [];
      const claimTip = await esploraTipHeight(fetchJson);
      let utxos: typeof cached = [];
      try {
        const fresh = await findBondFundingUtxos({ address: rec.bond.address, fetchJson, minConfs: defaultMinConfs(BOND_NETWORK) });
        if (fresh.length > 0) {
          utxos = fresh.map((f) => f.utxo);
        } else if (cached.length > 0) {
          // Scan succeeded but the address is EMPTY while we remember deposits: the
          // bond leaf is owner-key-only, so a spend of those UTXOs can only ever be
          // the owner's reclaim (this device crashed post-broadcast, or another
          // device swept). Adopt the on-chain spend as the reclaim.
          const out = await esploraOutspend(fetchJson, cached[0].txid, cached[0].index).catch(() => null);
          if (out?.spent && out.txid) {
            upsertCommitmentBond({ ...rec, phase: "reclaimed", reclaimTxid: out.txid });
            return { txid: out.txid, alreadyReclaimed: true };
          }
          // An empty current chain read cannot authorize spending cached outpoints.
        }
      } catch { throw new Error("Couldn’t verify this bond on Bitcoin. Try again before claiming."); }
      assertBondClaimReady(rec, { tip: claimTip, unspent: utxos.length > 0 });
      if (utxos.length === 0) throw new Error("This bond isn't funded yet.");
      // ⚠ Real sats: reclaim the arbiter's OWN bond to their own key. Re-derive the
      // private key from the seed (never stored). The reclaim tx carries nLockTime =
      // lockUntil, so CONSENSUS is the authority on whether the term has passed — we
      // attempt the broadcast and translate a genuine too-early rejection into a calm
      // message (instead of pre-guessing from a load-balanced, jittery tip height).
      const words = await readExistingSeed(client, signer, true);
      // Re-derive at THIS bond's persisted index (default 0 for legacy single-key bonds).
      const { priv, xonly } = deriveBondSigningKey(words.join(" "), { network: BOND_NETWORK, index: rec.keyIndex ?? 0 });
      // Sanity: the re-derived key MUST reproduce the bond's stored key (right seed +
      // index) — otherwise the sig wouldn't satisfy the leaf. Fail loud, never broadcast.
      if (xonly.length !== rec.bond.ownerXonly.length || !xonly.every((b, i) => b === rec.bond.ownerXonly[i])) {
        throw new Error("Bond key mismatch — cannot reclaim (unexpected seed or key index).");
      }
      const reclaimAddress = btcSigner.p2tr(xonly, undefined, BOND_NETWORK).address as string;
      // Dynamic reclaim fee: query the live mempool rate (non-urgent ~1h tier),
      // floored at the flat default so an unreachable Esplora still relays + confirms.
      const feeRate = await esploraRecommendedFeeRate(fetchJson, { floorPerVb: DEFAULT_RECLAIM_FEE_RATE });
      const feeSats = estimateReclaimFeeSats(rec.bond, utxos.length, feeRate);
      const total = utxos.reduce((s, u) => s + u.amountSats, 0n);
      let reclaimDestination: CommitmentReclaimDestination;
      let creditOperationId: string | undefined;
      let pendingCreditOperationId: string | undefined;
      let chamaDepositAddress: string | null = null;
      let fallbackReason = "Chama is not available right now; reclaimed to the bond key instead.";

      if (destinationChoice.kind === "chama") {
        const fedimint = fedimintRef.current;
        if (fedimint && fedimint.isInitialized() && fedimint.isJoined()) {
          try {
            const onchainInfo = await fedimint.getOnchainInfo();
            const minimumDepositSats = BigInt(Math.max(
              1,
              Math.trunc(onchainInfo.minimumDepositSats || onchainInfo.pegInFeeSats + 1),
            ));
            const outputSats = total - feeSats;
            if (outputSats >= minimumDepositSats) {
              const deposit = await fedimint.createOnchainDepositAddress(
                buildChamaOperationMeta({ flow: "bond_reclaim", reason: bondId }),
              );
              chamaDepositAddress = deposit.address;
              pendingCreditOperationId = deposit.operationId;
            } else {
              fallbackReason = `Reclaim output is below the federation deposit minimum (${outputSats.toString()} sats < ${minimumDepositSats.toString()} sats); reclaimed to the bond key instead.`;
            }
          } catch (error) {
            console.warn("[chama] Falling back to self-custody bond reclaim address:", error);
            fallbackReason = "Chama deposit was unavailable; reclaimed to the bond key instead.";
          }
        }
        const resolved = resolveReclaimDestination({
          choice: destinationChoice,
          bondKeyAddress: reclaimAddress,
          network: BOND_NETWORK,
          chamaDepositAddress,
          fallbackReason,
        });
        if (!resolved.ok) throw new Error(resolved.message);
        reclaimDestination = resolved.destination;
        if (reclaimDestination.actual === "chama") creditOperationId = pendingCreditOperationId;
      } else {
        const resolved = resolveReclaimDestination({
          choice: destinationChoice,
          bondKeyAddress: reclaimAddress,
          network: BOND_NETWORK,
        });
        if (!resolved.ok) throw new Error(resolved.message);
        reclaimDestination = resolved.destination;
      }

      if (reclaimDestination.actual === "chama" && !creditOperationId) {
        reclaimDestination = {
          requested: "chama",
          actual: "bond-key",
          address: reclaimAddress,
          fallbackReason: "Chama deposit was unavailable; reclaimed to the bond key instead.",
        };
      }
      const creditedToChama = reclaimDestination.actual === "chama";
      const destination = reclaimDestination.address;
      const rawTx = buildReclaimTx({ bond: rec.bond, utxos, ownerPriv: priv, destination, feeSats });
      let txid: string;
      try {
        txid = await esploraBroadcast(base, rawTx);
      } catch (e: any) {
        const msg = e?.message ?? "";
        if (/non-final|locktime|checklocktime|not.*final/i.test(msg)) {
          throw new Error(`Almost — the chain hasn't quite reached your unlock block (${rec.bond.lockUntil}) yet. Give it a minute and try again; your bond is safe.`);
        }
        if (/missingorspent|already.*(mempool|chain|known)|txn-already/i.test(msg)) {
          // Inputs already swept — only the owner's key can do that. Recover the txid.
          const out = await esploraOutspend(fetchJson, utxos[0].txid, utxos[0].index).catch(() => null);
          if (out?.spent && out.txid) {
            upsertCommitmentBond({ ...rec, phase: "reclaimed", utxos, reclaimTxid: out.txid });
            return { txid: out.txid, alreadyReclaimed: true };
          }
        }
        throw e;
      }
      upsertCommitmentBond({
        ...rec,
        phase: "reclaimed",
        utxos,
        reclaimTxid: txid,
        reclaimDestination,
        ...(creditedToChama ? { creditTxid: txid } : {}),
        ...(creditOperationId ? { creditOperationId } : {}),
      });
      if (creditOperationId) watchBondOnchainCredit(creditOperationId, bondId);
      return {
        txid,
        creditedToChama,
        ...(creditOperationId ? { creditOperationId } : {}),
        destinationAddress: destination,
        reclaimDestination,
        ...(reclaimDestination.actual === "bond-key" ? { returnAddress: reclaimAddress } : {}),
      };
    },
    creditReclaimedCommitmentBond: async (bondId: string) => {
      const rec = getCommitmentBond(bondId);
      if (!rec) throw new Error("Unknown bond.");
      if (!rec.reclaimTxid) throw new Error("Reclaim the bond first, then credit it to Chama.");
      if (rec.creditTxid) {
        if (rec.creditOperationId) watchBondOnchainCredit(rec.creditOperationId, bondId);
        return {
          txid: rec.creditTxid,
          ...(rec.creditOperationId ? { operationId: rec.creditOperationId } : {}),
          alreadyCredited: true,
        };
      }
      if (rec.reclaimDestination && rec.reclaimDestination.actual !== "bond-key") {
        throw new Error("This bond was not reclaimed to the Chama-controlled bond key, so Chama cannot sweep it.");
      }
      const client = clientRef.current;
      const signer = signerRef.current;
      if (!client || !signer) throw new Error("Reconnect to credit your reclaimed bond.");
      const fedimint = fedimintRef.current;
      if (!fedimint || !fedimint.isInitialized() || !fedimint.isJoined()) {
        markFedimintWalletNotReady();
        throw new Error(FEDIMINT_WALLET_NOT_READY);
      }
      const base = defaultEsploraBase(BOND_NETWORK);
      const fetchJson = esploraFetcher(base);
      const words = await readExistingSeed(client, signer, true);
      const { priv, xonly } = deriveBondSigningKey(words.join(" "), { network: BOND_NETWORK, index: rec.keyIndex ?? 0 });
      if (xonly.length !== rec.bond.ownerXonly.length || !xonly.every((b, i) => b === rec.bond.ownerXonly[i])) {
        throw new Error("Bond key mismatch — cannot credit reclaimed sats (unexpected seed or key index).");
      }
      const returnAddress = btcSigner.p2tr(xonly, undefined, BOND_NETWORK).address as string;
      const found = await findBondFundingUtxos({
        address: returnAddress,
        fetchJson,
        minConfs: defaultMinConfs(BOND_NETWORK),
      });
      const utxos = found.map((f) => f.utxo);
      if (utxos.length === 0) {
        const out = await esploraOutspend(fetchJson, rec.reclaimTxid, 0).catch(() => null);
        if (out?.spent && out.txid) {
          upsertCommitmentBond({ ...rec, phase: "reclaimed", creditTxid: out.txid });
          return { txid: out.txid, alreadyCredited: true };
        }
        throw new Error("No reclaimed sats are confirmed at the return address yet. Wait for the reclaim to confirm, then try again.");
      }
      const feeRate = await esploraRecommendedFeeRate(fetchJson, { floorPerVb: DEFAULT_RECLAIM_FEE_RATE });
      const feeSats = estimateKeyPathSweepFeeSats(utxos.length, feeRate);
      const total = utxos.reduce((s, u) => s + u.amountSats, 0n);
      const sendSats = total - feeSats;
      const onchainInfo = await fedimint.getOnchainInfo();
      const minimumDepositSats = BigInt(Math.max(
        1,
        Math.trunc(onchainInfo.minimumDepositSats || onchainInfo.pegInFeeSats + 1),
      ));
      if (sendSats < minimumDepositSats) {
        throw new Error(`Reclaimed amount is too small to credit to Chama after fees (${sendSats.toString()} sats < ${minimumDepositSats.toString()} sats minimum).`);
      }
      const deposit = await fedimint.createOnchainDepositAddress(
        buildChamaOperationMeta({ flow: "bond_credit", reason: bondId }),
      );
      const rawTx = buildKeyPathSweepTx({
        ownerXonly: xonly,
        utxos,
        ownerPriv: priv,
        destination: deposit.address,
        feeSats,
        network: BOND_NETWORK,
      });
      let txid: string;
      try {
        txid = await esploraBroadcast(base, rawTx);
      } catch (e: any) {
        const msg = e?.message ?? "";
        if (/missingorspent|already.*(mempool|chain|known)|txn-already/i.test(msg)) {
          const out = await esploraOutspend(fetchJson, utxos[0].txid, utxos[0].index).catch(() => null);
          if (out?.spent && out.txid) {
            upsertCommitmentBond({ ...rec, phase: "reclaimed", creditTxid: out.txid, creditOperationId: deposit.operationId });
            watchBondOnchainCredit(deposit.operationId, bondId);
            return { txid: out.txid, operationId: deposit.operationId, amountSats: sendSats, alreadyCredited: true };
          }
        }
        throw e;
      }
      upsertCommitmentBond({
        ...rec,
        phase: "reclaimed",
        creditTxid: txid,
        creditOperationId: deposit.operationId,
      });
      watchBondOnchainCredit(deposit.operationId, bondId);
      return { txid, operationId: deposit.operationId, amountSats: sendSats };
    },
    getBondChainTip: async () => esploraTipHeight(esploraFetcher(defaultEsploraBase(BOND_NETWORK), { network: BOND_NETWORK })),
    publishBondAnnouncement: async (bondId: string, community: string, roles?: readonly BondRole[]) => {
      const client = clientRef.current;
      const signer = signerRef.current;
      if (!client || !signer) throw new Error("Not connected");
      const rec = getCommitmentBond(bondId);
      if (!rec) throw new Error("Unknown bond — post it first.");
      if (rec.phase !== "locked") throw new Error("Announce a bond only once it's funded and locked.");
      const npub = await signer.getPublicKey();
      // A0: when this bond was created by renewing a previous one, carry the
      // hop so the tenure walk (A1) has a chain to follow. Derived entirely
      // from what the commitment store already persists — a renewal genuinely
      // spends the previous bond's output, so the claim is chain-checkable.
      // Fails SOFT: an unresolvable predecessor announces without lineage
      // rather than blocking a real bond from being announced at all.
      // Keep the whole chain: legacy community-addressed renewals replaced
      // predecessor announcements. Per-bond addressing cannot restore those
      // old ancestors. This device's commitment store is the only place
      // the full history survives, so it publishes all of it and lets any
      // reader prove each hop independently.
      let lineage: BondLineage | undefined;
      try {
        const hops: BondLineageHop[] = [];
        const walked = new Set<string>([rec.bondId]);
        let cursor = rec.renewedFromBondId ? getCommitmentBond(rec.renewedFromBondId) : null;
        while (cursor && hops.length < MAX_LINEAGE_HOPS) {
          if (walked.has(cursor.bondId)) break; // corrupt store: a renewal loop
          walked.add(cursor.bondId);
          const fromTxid = cursor.utxos?.[0]?.txid;
          if (!fromTxid) break; // no funding outpoint ⇒ nothing a verifier could check
          hops.push({
            fromXonly: [...cursor.bond.ownerXonly].map((b) => b.toString(16).padStart(2, "0")).join(""),
            fromLockUntil: cursor.bond.lockUntil,
            fromTxid,
          });
          cursor = cursor.renewedFromBondId ? getCommitmentBond(cursor.renewedFromBondId) : null;
        }
        if (hops.length > 0) lineage = { hops, rootTxid: hops[hops.length - 1].fromTxid };
      } catch (e) {
        // Fails SOFT: a bond announcing without its history under-reports its
        // own tenure, which is always better than not announcing at all.
        console.warn("[chama] bond lineage unavailable; announcing without it:", e);
      }
      const unsigned = buildBondAnnouncementEvent({
        pubkey: npub, community,
        ownerXonly: rec.bond.ownerXonly, lockUntil: rec.bond.lockUntil,
        amountSats: rec.amountSats, network: BOND_NETWORK, address: rec.bond.address,
        ...(roles ? { roles } : {}),
        ...(lineage ? { lineage } : {}),
      });
      const signed = await signer.signEvent(unsigned as any);
      await client.publishRaw(signed);
      return { community, address: rec.bond.address };
    },
    recoverMyBonds: async (opts) => {
      const client = clientRef.current, signer = signerRef.current;
      if (!client || !signer) throw new Error("Not connected — reconnect, then Retry.");
      const myPubkey = await signer.getPublicKey();
      const reading = await client.queryPublicConduct({ kinds: [ARBITER_BOND_ANNOUNCEMENT_KIND], authors: [myPubkey] } as any, 6_000);
      // Recovery only ever ADDS bonds proven on chain; it never removes or
      // rewrites one. So a partial relay read (one slow relay missed EOSE) is
      // still safe to use: recover what was found and say plainly that some
      // announcements may be missing (6.4.23 RC: the hard failure made Retry
      // look broken, since a slow relay failed it the same way every time).
      const events = reading.events;
      const parsed = selectLatestAnnouncements(events).filter(a => a.npub === myPubkey && a.network === (BOND_NETWORK === PUBLIC_SIGNET ? 'signet' : 'mainnet'));
      const fetchJson = esploraFetcher(defaultEsploraBase(BOND_NETWORK), { network: BOND_NETWORK });
      const report = await recoverOwnedBonds(parsed, listCommitmentBonds(), {
        network: BOND_NETWORK, seed: () => readExistingSeed(client, signer, opts?.allowUserAction === true),
        readUtxos: async address => (await findBondFundingUtxos({ address, fetchJson, minConfs: defaultMinConfs(BOND_NETWORK) })).map(x => x.utxo),
        save: upsertCommitmentBond,
      });
      if (!reading.complete) {
        report.issues = [...(report.issues ?? []), { reason: 'Some relays did not answer in time.', code: 'announcements-incomplete' }];
      }
      return report;
    },
    findMyBond: async (address, lockUntil) => {
      const client = clientRef.current, signer = signerRef.current;
      if (!client || !signer) throw new Error("Not connected — reconnect, then Retry.");
      const fetchJson = esploraFetcher(defaultEsploraBase(BOND_NETWORK), { network: BOND_NETWORK });
      const record = await findOwnedBond(address, lockUntil, listCommitmentBonds(), {
        network: BOND_NETWORK, seed: () => readExistingSeed(client, signer, true),
        readUtxos: async address => (await findBondFundingUtxos({ address, fetchJson, minConfs: defaultMinConfs(BOND_NETWORK) })).map(x => x.utxo),
        save: upsertCommitmentBond,
      });
      return { bondId: record.bondId };
    },
    fetchMyBonds: async (): Promise<VerifiedBond[]> => {
      // #77: the user's OWN announced bonds, chain-verified — so the Dashboard
      // shows a live bond on a fresh device (no local commitment record yet).
      // Failed relay/chain reads reject so Manage can explain and retry; they
      // are never an empty-bond reading. Each announcement is chain-verified.
      try {
        const client = clientRef.current;
        const signer = signerRef.current;
        if (!client || !signer) throw new Error('Reconnect to check your bonds.');
        const myPubkey = (await signer.getPublicKey()).trim().toLowerCase();
        const events = await client.queryOnce(
          { kinds: [ARBITER_BOND_ANNOUNCEMENT_KIND], authors: [myPubkey] } as any, 6_000,
        );
        const latest = selectLatestAnnouncements(events as any).filter(
          (a: any) => a.npub.toLowerCase() === myPubkey,
        );
        if (latest.length === 0) return [];
        const fetchJson = esploraFetcher(defaultEsploraBase(BOND_NETWORK), { network: BOND_NETWORK });
        const tip = await esploraTipHeight(fetchJson);
        const verified: VerifiedBond[] = [];
        for (const a of latest) {
          const v = await verifyBondAnnouncement(a, { network: BOND_NETWORK, fetchJson, tipHeight: tip });
          if (v) verified.push(v);
        }
        await resolveLineageTenure(verified, fetchJson);
        return verified;
      } catch (e) {
        console.warn("[chama] fetchMyBonds failed:", e);
        throw e;
      }
    },
    /**
     * Fault-attested arbiters (kind 38136) among the given candidates.
     *
     * Queried by `#p` so this only ever asks about arbiters we're actually
     * considering. Verification needs each attested trade's chain — an
     * attestation is only real if BOTH principals of a SETTLED disputed trade
     * signed it — so referenced trades are loaded, bounded, preferring what is
     * already in memory.
     *
     * FAIL-OPEN by design: any error, timeout, or unloadable trade yields an
     * empty set. A relay hiccup must never invent an exclusion, and the caller
     * treats the result as a preference that can never empty the pool.
     */
    fetchFaultExcludedArbiters: async (candidates: readonly string[]): Promise<string[]> => {
      const client = clientRef.current;
      if (!client || candidates.length === 0) return [];
      try {
        const events = await client.queryOnce(
          { kinds: [ARBITER_FAULT_KIND], "#p": [...candidates] } as any, 6_000,
        );
        if (events.length === 0) return [];

        // Load the referenced trades so each attestation can be verified
        // against its own chain. Bounded — a flood of fabricated ids must not
        // turn one CREATE into a hundred chain fetches.
        const referenced: string[] = [];
        for (const event of events as any[]) {
          const record = parseArbiterFaultEvent(event);
          if (record && !referenced.includes(record.payload.escrowId)) {
            referenced.push(record.payload.escrowId);
          }
          if (referenced.length >= FAULT_VERIFY_TRADE_CAP) break;
        }
        const states = new Map<string, EscrowState | null>();
        for (const id of referenced) {
          const known = client.getState(id);
          if (known) { states.set(id, known); continue; }
          states.set(id, await client.loadEscrow(id).catch(() => null));
        }

        const pairs = selectArbiterFaultPairs(events as any, (id) => states.get(id) ?? null);
        return excludedArbitersNow(pairs, Math.floor(Date.now() / 1000));
      } catch (e) {
        console.debug("[chama] fault-attestation fetch failed (fail-open):", (e as Error)?.message || e);
        return [];
      }
    },

    fetchCommunityBonds: async (
      community: string,
      opts?: { allowCachedFallback?: boolean },
    ) => {
      const client = clientRef.current;
      if (!client) throw new Error("Not connected");
      const allowCachedFallback = opts?.allowCachedFallback !== false;
      // Stamp-hardening (the flaky-bondedArbiters fix): this fetch feeds the
      // CREATE-time bonded stamp, where a silent empty result = silent
      // arbiter-revenue loss on the whole trade. So: (1) retry an EMPTY relay
      // read once (empty is ambiguous — no announcements vs a flap), and
      // (2) on any failure OR an empty verify, fall back to the last
      // chain-verified cached set (12h TTL) instead of returning nothing.
      try {
        let events = await readCommunityBondEvents(community, filter => client.queryOnce(filter, 6_000));
        if (events.length === 0) {
          await new Promise((r) => setTimeout(r, 800));
          events = await readCommunityBondEvents(community, filter => client.queryOnce(filter, 6_000));
        }
        const latest = selectLatestAnnouncements(events as any).filter(a => a.community === community);
        const fetchJson = esploraFetcher(defaultEsploraBase(BOND_NETWORK), { network: BOND_NETWORK });
        const tip = await esploraTipHeight(fetchJson).catch(() => undefined);
        // ⭐ Each announcement is chain-verified (recompute address + read on-chain);
        // an unfunded or unreproducible claim is dropped, never counted.
        const verified: VerifiedBond[] = [];
        for (const a of latest) {
          const v = await verifyBondAnnouncement(a, { network: BOND_NETWORK, fetchJson, tipHeight: tip });
          if (v) verified.push(v);
        }
        await resolveLineageTenure(verified, fetchJson);
        if (verified.length > 0) {
          writeCachedCommunityBonds(community, verified);
          return readCachedCommunityBonds(community) ?? verified;
        }
        // Empty after the retry: either genuinely bond-less or a flap that
        // outlived the retry. Prefer recent verified truth while it's fresh.
        return allowCachedFallback
          ? readCachedCommunityBonds(community) ?? verified
          : verified;
      } catch (e) {
        const cached = allowCachedFallback ? readCachedCommunityBonds(community) : null;
        if (cached) {
          console.warn(
            `[chama] fetchCommunityBonds(${community}): live fetch failed — using cached chain-verified set:`, e,
          );
          return cached;
        }
        throw e;
      }
    },
    fetchBondedArbiterCounts: async (): Promise<Record<string, number>> => {
      const client = clientRef.current;
      if (!client) throw new Error("Not connected");
      const worldwideSnapshot = readCachedBondedArbiterCounts();
      // Public, chain-verified bond data is deliberately device-global. Use it
      // immediately across fresh nsec signups, but keep refreshing: a still-valid
      // snapshot may have been written just before a new community announcement.
      // Returning it as final truth hid that bond for the full 12-hour TTL.
      const cachedCounts: Record<string, number> = { ...(worldwideSnapshot ?? {}) };
      for (const community of COMMUNITY_REGISTRY) {
        const cachedBonds = readCachedCommunityBonds(community.slug);
        const count = cachedBonds ? bondedArbitersForCommunity(cachedBonds).length : 0;
        if (count > 0) cachedCounts[community.slug] = count;
      }
      // A cache hit may cover only ONE community (for example, a detail view
      // verified us-blf yesterday). It is a fallback, not proof that the
      // worldwide country-list snapshot is complete. Always revalidate the
      // batched relay set; otherwise one partial cache entry suppresses every
      // other country's count until its 12-hour TTL expires.
      // `state.connected` means the client has been constructed; websocket
      // handshakes may still be finishing. The country picker mounts in that
      // exact window on a fresh nsec, so wait briefly for one live relay rather
      // than converting startup timing into a false global zero.
      const relayDeadline = Date.now() + 1_500;
      while (client.getConnectedRelayCount() < 1 && Date.now() < relayDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      // ONE batched read across every community (no #d filter). First ask the
      // relay(s) already open. relay.chama.community is normally first and this
      // makes a durable/cached answer sub-second instead of paying the generic
      // five-second history quorum gate. If it has no announcements, make ONE
      // normal quorum read so older bonds stranded on public relays can heal.
      const filter = { kinds: [ARBITER_BOND_ANNOUNCEMENT_KIND], limit: 500 } as any;
      let events = await client.queryOnce(filter, 1_500, { quorumBudgetMs: 0 });
      let usedPublicFallback = false;
      if (events.length === 0) {
        usedPublicFallback = true;
        events = await client.queryOnce(filter, 3_500);
      }
      const byCommunity = groupLatestAnnouncementsByCommunity(events as any);
      if (byCommunity.size === 0) return cachedCounts;
      // Historical 38135s pre-date the durable Chama relay and currently live
      // mostly on flaky public relays. Whoever successfully sees them repairs
      // that durability gap by re-offering the ORIGINAL signed events. No keys,
      // resigning, or state mutation: the same immutable event id is copied to
      // today's relay set. Future fresh browsers can then use the fast path.
      if (usedPublicFallback) {
        void mapPool(events.slice(0, 72), 3, event =>
          client.publishRaw(event).then(() => true).catch(() => false),
        ).catch(() => {});
      }
      const controller = new AbortController();
      const deadline = setTimeout(() => controller.abort(), 6_000);
      const fetchJson = esploraFetcher(defaultEsploraBase(BOND_NETWORK), {
        network: BOND_NETWORK,
        signal: controller.signal,
        timeoutMs: 4_500,
      });
      const tip = await esploraTipHeight(fetchJson).catch(() => null);
      if (tip === null) { clearTimeout(deadline); return cachedCounts; }
      const counts: Record<string, number> = {};
      // Verify the world list as one bounded pool. The old community-by-community
      // loop multiplied slow Esplora responses by every represented chama and
      // could make a one-digit onboarding label take minutes.
      const candidates = [...byCommunity.entries()].flatMap(([community, anns]) =>
        anns.slice(0, 12).map(announcement => ({ community, announcement })),
      ).slice(0, 72);
      // One on-chain commitment may intentionally license the same arbiter in
      // several chamas. Verify that address once, then project the verified
      // result back onto each signed community announcement. The previous loop
      // asked Esplora for the identical address once per country (currently six
      // times for the main BLF arbiter), wasting the picker's startup budget.
      const verificationByCommitment = new Map<string, Promise<VerifiedBond | null>>();
      const verified = await mapPool(candidates, 6, ({ community, announcement }) => {
        const key = `${announcement.network}:${announcement.ownerXonly}:${announcement.lockUntil}`;
        let verification = verificationByCommitment.get(key);
        if (!verification) {
          verification = verifyBondAnnouncement(
            announcement, { network: BOND_NETWORK, fetchJson, tipHeight: tip },
          ).catch(() => null);
          verificationByCommitment.set(key, verification);
        }
        return verification.then(bond => ({
          community,
          bond: bond ? { ...bond, community } : null,
        }));
      });
      clearTimeout(deadline);
      const verifiedByCommunity = new Map<string, VerifiedBond[]>();
      for (const result of verified) {
        if (!result.bond) continue;
        const list = verifiedByCommunity.get(result.community) ?? [];
        list.push(result.bond);
        verifiedByCommunity.set(result.community, list);
      }
      for (const [community, bonds] of verifiedByCommunity) {
        if (bonds.length > 0) writeCachedCommunityBonds(community, bonds);
        // Empty ratings map: the list needs the FUNDED+ACTIVE distinct-arbiter
        // count only (computeChamaLiveness owns that predicate + dedup).
        const n = computeChamaLiveness(community, bonds, new Map(), tip).arbiterCount;
        if (n > 0) counts[community] = n;
      }
      const result = { ...cachedCounts, ...counts };
      writeCachedBondedArbiterCounts(result);
      return result;
    },
    getChamaLiveness: async (community: string, signal?: AbortSignal): Promise<ChamaLiveness> => {
      const client = clientRef.current;
      if (!client) throw new Error("Not connected");
      const throwIfAborted = () => {
        if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      };
      throwIfAborted();
      // 1. Chain-verified bonds for the community + the chain tip they were verified against.
      const fetchJson = esploraFetcher(defaultEsploraBase(BOND_NETWORK), { signal, timeoutMs: 4_500, network: BOND_NETWORK });
      // Relay history and the chain tip are independent. Fetch them together;
      // doing them serially made the minimum wait the sum of both networks.
      const { tip, bonds } = await readLivenessBonds({
        community, network: BOND_NETWORK, fetchJson, signal,
        readAnnouncements: async () => {
          const reads = await Promise.all(communityBondFilters(community).map(filter => client.queryPublicConduct(filter, 3_500)));
          return { events: [...new Map(reads.flatMap(read => read.events).map(event => [event.id, event])).values()], complete: reads.every(read => read.complete) };
        },
      });
      throwIfAborted();
      // 2. Ratings are enrichment, not permission to reveal the bonded count.
      // Use only already-hydrated trades and a short relay read. The previous
      // path loaded up to 12 historical escrow chains here, turning Me,
      // Dashboard, and onboarding into a hidden history-hydration job.
      const npubs = [...new Set(bonds.map((b) => b.npub.toLowerCase()))];
      const ratingsByNpub = new Map<string, LivenessRatingSummary>();
      if (npubs.length > 0) {
        const events = await client.queryOnce(
          { kinds: [RATING_KIND], "#p": npubs, limit: 500 } as any, 1_200,
        ).catch(() => []);
        throwIfAborted();
        for (const npub of npubs) {
          const agg = aggregateVerifiedRatings(events as any, npub, (id) => client.getState(id));
          if (agg.count > 0) ratingsByNpub.set(npub, agg);
        }
      }
      // 3. Pure composite.
      return computeChamaLiveness(community, bonds, ratingsByNpub, tip);
    },
    publishCommunityReport: async (input: CommunityRequestInput) => {
      const signer = signerRef.current;
      if (!signer) throw new Error("Not connected");
      // Reuse the active signer (NsecSigner et al.) — detectSigner() can't see
      // an nsec login, so the sender must be handed the signer explicitly.
      return sendCommunityRequestToGlobalArbiters(input, { signer });
    },
    authorizeImageUpload: async (url: string, method: "POST") => {
      const signer = signerRef.current;
      if (!signer) throw new Error("Reconnect your signer before uploading photos.");
      const signed = await signer.signEvent({
        kind: 27235,
        created_at: Math.floor(Date.now() / 1000),
        content: "",
        // A nonce makes rapid multi-image uploads distinct even when several
        // signatures share the same one-second Nostr timestamp. Some hosts
        // reject an identical NIP-98 event as a replay.
        tags: [["u", url], ["method", method], ["nonce", crypto.randomUUID()]],
      });
      return `Nostr ${btoa(JSON.stringify(signed))}`;
    },
    fetchArbiterApplications: async (community: string, excludePubkeys?: string[]) => {
      const client = clientRef.current;
      if (!client || !community) return [];
      const events = await client.queryOnce(
        { kinds: [ARBITER_APPLICATION_KIND], "#d": [community], limit: 50 } as any,
        5_000,
      );
      return collectArbiterApplications(events, { excludePubkeys }).map(app => ({
        applicant: app.applicant,
        statement: app.statement,
        createdAt: app.createdAt,
      }));
    },
    rateCounterparty: async (tradeId: string, ratee: string, thumb: RatingThumb) => {
      const client = clientRef.current;
      const signer = signerRef.current;
      if (!client || !signer) throw new Error("Not connected");
      const unsigned = buildRatingEvent({ tradeId, ratee, thumb });
      const signed = await signer.signEvent(unsigned as any);
      await client.publishRaw(signed);
    },
    fetchRatingSummary: async (ratee: string): Promise<AggregateRatings> => {
      const client = clientRef.current;
      if (!client || !ratee) return { count: 0, positive: 0, negative: 0 };
      const events = await client.queryOnce(
        { kinds: [RATING_KIND], "#p": [ratee.toLowerCase()], limit: 500 } as any,
        5_000,
      );
      const missingTradeIds = [...new Set(
        (events as any[])
          .map((event) => parseRatingEvent(event as any)?.tradeId ?? null)
          .filter((id): id is string => !!id && !client.getState(id)),
      )].slice(0, 25);
      await Promise.all(missingTradeIds.map(async (id) => {
        try {
          await client.loadEscrow(id);
        } catch (e) {
          console.debug(`[chama] rating summary: couldn't load verifying trade ${id}`, e);
        }
      }));
      // Each rating is verified against the trade THIS client knows: a rating on
      // a trade we can't see, or one that never settled, never counts.
      return aggregateVerifiedRatings(events as any, ratee, (id) => client.getState(id));
    },
    fetchMyGivenRatings: async (): Promise<Array<{ tradeId: string; ratee: string; thumb: RatingThumb; ratedAt?: number }>> => {
      const client = clientRef.current;
      const signer = signerRef.current;
      if (!client || !signer) return [];
      const me = (await signer.getPublicKey()).toLowerCase();
      const events = await client.queryOnce(
        { kinds: [RATING_KIND], authors: [me], limit: 500 } as any,
        5_000,
      );
      // Newest thumb per (trade, ratee): what the one-tap surfaces read to show
      // "rated" instead of an active button.
      const latest = new Map<string, { tradeId: string; ratee: string; thumb: RatingThumb; at: number }>();
      for (const e of events as any[]) {
        const r = parseRatingEvent(e);
        if (!r || r.rater !== me) continue;
        const key = `${r.tradeId}:${r.ratee}`;
        const ex = latest.get(key);
        if (!ex || r.createdAt > ex.at) {
          latest.set(key, { tradeId: r.tradeId, ratee: r.ratee, thumb: r.thumb, at: r.createdAt });
        }
      }
      return [...latest.values()].map(({ tradeId, ratee, thumb, at }) => ({ tradeId, ratee, thumb, ratedAt: at }));
    },
    spendNotes: async (
      amountMsats: number,
      meta?: ChamaOperationMeta,
      includeInvite = false,
    ) => {
      const bridge = requireBridge();
      const notes = includeInvite
        ? await bridge.spendNotesForExport(amountMsats, meta)
        : await bridge.spendNotes(amountMsats, meta, false);
      refreshBalanceRef.current?.().catch(() => {});
      return notes;
    },
    redeemEcash: async (oobNotes: string, meta?: ChamaOperationMeta) => {
      const bridge = requireBridge();
      await bridge.redeemEcash(oobNotes, meta);
      refreshBalanceRef.current?.().catch(() => {});
    },
    reclaimRejectedLock: async (id: string) => {
      const bridge = requireBridge();
      const client = clientRef.current!;
      const verified = await client.loadEscrow(id);
      const owner = await client.getPubkey();
      if (!verified || !rejectedLockRecovery(verified, getPendingNativeLock(id), owner)) {
        throw new Error("Chama cannot yet verify this funding refund. The saved sats have been kept.");
      }
      const outcome = await bridge.settlePendingNativeLock(id, {ignoreAttemptCap: true, reclaimRejected: true});
      if (outcome !== "reabsorbed") {
        throw new Error("Chama could not confirm the wallet credit. The recovery record has been kept; check Wallet and retry.");
      }
      await refreshBalanceRef.current?.();
      updateEscrow(id, client.getState(id)!);
    },
    withdrawWithheldLock: async (id: string) => {
      const bridge = requireBridge();
      const state = await bridge.withdrawWithheldLock(id);
      await refreshBalanceRef.current?.();
      const latest = state ?? clientRef.current?.getState(id);
      if (latest) updateEscrow(id, latest);
    },
    reabsorbBearerNotes: async (
      input: import("../fedimint/reabsorb-bearer-notes.js").ReabsorbInput,
    ) => {
      const bridge = requireBridge();
      const result = await bridge.reabsorbBearerNotes(input);
      // Refresh on EVERY outcome, not just `recovered`: a `dead` verdict is
      // frequently the moment a stale surface stops disagreeing with the real
      // balance, and that is the number the user is about to look at.
      refreshBalanceRef.current?.().catch(() => {});
      return result;
    },
    subscribeDeposit: (operationId, cb) => fedimintRef.current?.subscribeDeposit(operationId, cb) ?? (() => {}),
    getLightningGatewayCount: () => fedimintRef.current?.getLightningGatewayCount() ?? Promise.resolve(null),
    supportsOnchain: () => fedimintRef.current?.supportsOnchain() ?? false,
    getOnchainInfo: async () => {
      const fedimint = fedimintRef.current;
      if (!fedimint || !fedimint.isInitialized() || !fedimint.isJoined()) {
        markFedimintWalletNotReady();
        throw new Error(FEDIMINT_WALLET_NOT_READY);
      }
      return fedimint.getOnchainInfo();
    },
    probeFederation: async () => {
      // v0.3.1 Phase 1: explicit probe seam for the Try-again path on
      // claim-bridge-threw. Doesn't pass through the HEALTH_TTL_MS cache
      // (createFundingInvoice does) — a retry intentionally wants a
      // fresh read. Returns a structured result; never throws.
      //
      // v0.3.1 Phase 3: also updates bootProbeState so a successful
      // retry-probe naturally unblocks the boot gate. If the user
      // reaches claim-bridge-threw → taps Try Again → probe succeeds,
      // the ChamaBar "⚠ unreachable" pill clears AND the Fund/Claim
      // buttons un-disable across the rest of the UI — single source
      // of truth.
      const fedimint = fedimintRef.current;
      if (!fedimint || !fedimint.isInitialized() || !fedimint.isJoined()) {
        markFedimintWalletNotReady();
        return { ok: false as const, error: FEDIMINT_WALLET_NOT_READY };
      }
      try {
        await fedimint.probeReachable();
        const at = Date.now();
        healthRef.current = { ok: true, at };
        updateFedimint({
          lastHealthOk: true,
          lastHealthAt: at,
          bootProbeState: "ok",
        });
        return { ok: true as const };
      } catch (e: any) {
        const message = errorText(e, "Federation unreachable");
        if (/FedimintClient not initialized/i.test(message)) {
          markFedimintWalletNotReady();
          return { ok: false as const, error: FEDIMINT_WALLET_NOT_READY };
        }
        const at = Date.now();
        healthRef.current = { ok: false, at };
        updateFedimint({
          lastHealthOk: false,
          lastHealthAt: at,
          bootProbeState: "failed",
        });
        return { ok: false as const, error: message };
      }
    },
    prewarmFunding: async () => {
      const fedimint = fedimintRef.current;
      if (!fedimint || !fedimint.isInitialized() || !fedimint.isJoined()) return;
      try {
        await fedimint.probeReachable();
        const at = Date.now();
        healthRef.current = { ok: true, at };
        updateFedimint({
          lastHealthOk: true,
          lastHealthAt: at,
          bootProbeState: "ok",
        });
      } catch (e) {
        console.debug("[chama] prewarmFunding skipped:", e);
      }
    },
    refreshBalance,
    getBalance: readBalance,
    resetLocalWallet,
    switchFederation,
    watchBrowseListings: (scope) => clientRef.current?.watchBrowseListings(scope) ?? (() => {}),
    watchPublicListings: (since?: number) => {
      clientRef.current?.watchPublicListings(since);
    },
    watchEscrow: (escrowId: string) => {
      clientRef.current?.watchEscrow(escrowId);
    },
    getCommunity: getUserCommunitySlug,
    setCommunity: setUserCommunitySlug,
  };

  return [state, actions];
}
