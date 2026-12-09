import { missingWebCrypto } from "../browser-capability-copy.js";
import { walletName } from "../wallet-names.js";
import type { OnchainInfo } from "../../fedimint/fedimint-client.js";
import { HoldToConfirm, buttonStyle } from "../components/Button.js";
import { CLAIM_HOLD_IN_SHEET } from "../claim-hold.js";
import { CardBack } from "../components/CardBack.js";
import { useCardDraft, type CardDraft } from "../hooks/useCardDraft.js";
import { SavedWalletRow } from "../components/SavedWalletRow.js";
import { getCommunityBySlug } from "../../communities/registry.js";
import { TradeAmount } from "../components/TradeAmount.js";
import { PaymentRails, PaymentButton, type PaymentRail } from "../components/PaymentCard.js";
// ══════════════════════════════════════════════════════════════════════════
// Chama — ClaimPayoutModal (v0.3.0 send-side atomic flow)
// ══════════════════════════════════════════════════════════════════════════
//
// User taps Claim → DestinationPicker presents payout destinations + new-
// address input + BOLT11 paste (Tier 1/2/3) → user picks destination
// → claimAndPayout dispatches decrypt-shares → SSS-combine →
// redeemEcash → outbound LN payment. The user never holds an
// intermediate balance (Pillar 2.1 Option B).
//
// Compositional contract: this modal mounts <DestinationPicker /> as
// the canonical consumer surface for Tier 1/2/3 destination input.
// Picker internals (destination-picker-logic.ts) are NOT reached here —
// the shell stays the entry point. Same discipline applied in Phase 4
// (recovery banner) and Phase 4 (destroy modal).
//
// Phase orchestration lives in src/payments/claim-and-payout.ts. This
// file is the React shell that renders the picker → running →
// terminal sequence.
//
// v0.3.1 Phase 1: adds the `claim-bridge-threw` terminal panel with a
// Try-again affordance. Per Q2 of the v0.3.1 plan, retry is two-step:
// (1) probe the federation; (2) if probe succeeds, re-dispatch
// claimAndPayout with the same destination; if probe fails, stay on
// the same terminal with an updated error message. Avoids the confusing
// "tapped Try again, got same error instantly" UX (Pillar 2.7).

import { useEffect, useMemo, useRef, useState } from "react";
import { T, inputStyle } from "../theme.js";
import { DestinationPicker, lnurlUnreachableText, resolveReceiveCode } from "../components/DestinationPicker.js";
import { isSimModeOn } from "../../sim/simMode.js";
import { sandboxClaimInvoice } from "../../sim/sim-wallet.js";
import { BitcoinAmount } from "../components/BitcoinAmount.js";
import { addOrTouchPayoutDestination, displayPayoutDestination, listPayoutDestinations, type PayoutDestination } from "../../payments/payout-destinations.js";
import {
  addOrTouchSavedNwcConnection, displayNwcConnection, listSavedNwcConnections,
  type SavedNwcConnection,
} from "../../payments/nwc-connections.js";
import {
  claimPayoutReserveSats,
  claimPayoutSats,
  MATERIAL_RECOVERY_MIN_SATS,
  type ClaimPayoutTarget,
} from "../../payments/lightning-fees.js";
import {
  EXTERNAL_SWAPS_ENABLED,
  getExternalSwapsForContext,
  openExternalSwap,
  type ExternalSwapMatch,
  type ExternalSwapProvider,
} from "../../payments/external-swap-registry.js";
import {
  buildTandoLightningAddress,
  formatKenyanMsisdnDisplay,
  isKenyaPayoutContext,
  isTandoLightningAddress,
  normalizeKenyanMsisdn,
  tandoMsisdnFromAddress,
  TANDO_LNADDRESS_DOMAIN,
} from "../../payments/tando-offramp.js";
import {
  buildChapsmartLightningAddress,
  formatTanzanianMsisdnDisplay,
  isTanzaniaPayoutContext,
  isChapsmartLightningAddress,
  normalizeTanzanianMsisdn,
  chapsmartMsisdnFromAddress,
  CHAPSMART_LNADDRESS_DOMAIN,
} from "../../payments/chapsmart-offramp.js";
import {
  buildStrikeLightningAddress,
  isStrikeLightningAddress,
  isUSPayoutContext,
  normalizeStrikeUsername,
  strikeUsernameFromAddress,
  STRIKE_CASH_CAVEAT,
  STRIKE_CASH_HINT,
  STRIKE_CASH_STEPS,
  STRIKE_LNADDRESS_DOMAIN,
} from "../../payments/strike-offramp.js";
import { resolveLightningAddressToInvoice, LnurlError } from "../../payments/lnurl.js";
import { useT, translate, getCurrentLang } from "../../i18n/index.js";
import { useBitcoinPrice } from "../hooks/useBitcoinPrice.js";
import { useFiatRates } from "../hooks/useFiatRates.js";
import { formatEstimatedFiatForMsats } from "../amount-display.js";
import { humanizeNwcError, resolveNwcConnectionToInvoice } from "../../payments/nwc.js";
import type {
  ClaimAndPayoutPhase,
  ClaimAndPayoutTerminal,
} from "../../payments/claim-and-payout.js";
import { EcashExportModal } from "./EcashExportModal.js";

export interface ClaimPayoutModalProps {
  federationName?: string;
  getOnchainInfo?: () => Promise<OnchainInfo>;
  getLightningGatewayCount?: () => Promise<number | null>;
  onWithdrawEcash?: () => void;
  /** Trade ID being claimed. Passed through to claimAndPayout. */
  escrowId: string;
  /** The trade is already CLAIMED: this sheet only resumes the payout, so the
   *  sats are in this app's wallet, not in the trade. */
  claimAlreadyPublished?: boolean;
  /** Post-escrow-fee payout amount in millisatoshis. claimAndPayout
   *  uses this as expectedDeltaMsats; the Lightning invoice amount is
   *  reduced slightly in the modal so the wallet can pay outbound LN
   *  fees from the same balance. */
  payoutMsats: number;
  /** E1.1 arbiter insurance: msats held back from the payout quote (the
   *  winner's 0.25% premium). The invoice/quote is sized from
   *  payoutMsats − premiumMsats so the residue stays in the wallet for
   *  the settle-time premium sweep. 0 = no insurance on this trade. */
  premiumMsats?: number;
  /** Saved Lightning Address payout destinations for the picker's Tier 1
   *  list. Caller fetches via listPayoutDestinations(); the modal does
   *  not re-fetch. */
  savedDestinations: PayoutDestination[];
  /** Saved NWC payout/funding wallets for the picker. */
  savedNwcConnections?: SavedNwcConnection[];
  /** User's selected country/community Chama. Enables local payout rails
   *  such as Chapsmart when the user lives in Tanzania. */
  homeCommunity?: string | null;
  /** Active trade community. Lets local payout handoffs key off the
   *  listing country instead of only the claimant's home Chama. */
  tradeCommunity?: string | null;
  /** Active trade fiat currency. Lets TZS trades expose Chapsmart even
   *  when an older user has no home-community selection yet. */
  fiatCurrency?: string | null;
  /** Bound to actions.claimAndPayout from useEscrow. */
  claimAndPayout: (
    escrowId: string,
    args: {
      bolt11?: string;
      onchainAddress?: string;
      payoutKind?: "lightning" | "onchain" | "ecash";
      expectedDeltaMsats: number;
      saveAfter: boolean;
      addressUsed?: string;
      onPhase: (phase: ClaimAndPayoutPhase) => void;
    },
  ) => Promise<ClaimAndPayoutTerminal>;
  confirmClaimEcashExport: (escrowId: string) => Promise<void>;
  /** Fedi Mini-App path: claim directly into the host Fedi wallet with
   *  window.fediInternal.receiveEcash instead of asking for a Lightning
   *  payout destination. */
  claimTarget?: ClaimPayoutTarget;
  /** v0.3.1 Phase 1: bound to actions.probeFederation. Called from the
   *  Try-again button on claim-bridge-threw terminal. Returns ok/error
   *  shape (never throws). The retry path only re-dispatches the claim
   *  if the probe returns ok. */
  probeFederation: () => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Closed when the modal terminates (success, cancel, or error).
   *  Consumer reads the terminal kind to surface a toast. Undefined
   *  means user dismissed the picker before resolving. */
  onClose: (terminal?: ClaimAndPayoutTerminal) => void;
}

/** Where the sats are while a saved wallet is asked for an invoice, or after
 *  that ask failed. Nothing has been paid out in either case. */
export function notPaidYetKey(claimAlreadyPublished: boolean): "claim.notStartedYet" | "claim.inWalletNotPaidYet" {
  return claimAlreadyPublished ? "claim.inWalletNotPaidYet" : "claim.notStartedYet";
}

type Stage =
  | { kind: "picking" }
  /** Asking a saved wallet for an invoice. The claim has NOT started; the
   *  sats are still in the trade (Jet, 6.4.25: this used to read
   *  "Recovering your share… your claim is published"). */
  | { kind: "resolving" }
  /** That ask failed. Still nothing claimed and nothing paid. */
  | { kind: "destination-failed"; error: string }
  | { kind: "running"; phase: ClaimAndPayoutPhase }
  | { kind: "terminal"; terminal: ClaimAndPayoutTerminal };

// The picker dispatches into Lightning (direct payout), Onchain (onchain
// payout), Tando / ChapSmart / Strike (native LUD-16 offramps — NOT
// redirects: Kenya `<phone>@bitcoin.co.ke`, Tanzania `<phone>@chapsmart.com`,
// US `<username>@strike.me`), or an external offramp-redirect provider drawn
// from `external-swap-registry.ts` (Banxaas / Bitika / Bitzed).
type PayoutMethod =
  | { kind: "lightning"; initialAddress?: string }
  | { kind: "onchain" }
  | { kind: "ecash" }
  | { kind: "tando" }
  | { kind: "chapsmart" }
  | { kind: "strike"; initialAddress?: string }
  | { kind: "external"; match: ExternalSwapMatch };

/** Stashed dispatch arguments from the initial picker resolve. Used by
 *  retry paths to re-dispatch with the same destination after a
 *  successful re-probe. */
interface DispatchArgs {
  bolt11?: string;
  onchainAddress?: string;
  payoutKind?: "lightning" | "onchain" | "ecash";
  saveAfter: boolean;
  addressUsed?: string;
  nwcConnectionString?: string;
  saveNwcAfter?: boolean;
}

const EMPTY_SAVED_NWC: SavedNwcConnection[] = [];

export function ClaimPayoutModal({
  federationName, getOnchainInfo,
  getLightningGatewayCount, onWithdrawEcash,
  escrowId,
  claimAlreadyPublished = false,
  payoutMsats,
  premiumMsats = 0,
  savedDestinations: initialDestinations,
  savedNwcConnections: initialConnections = EMPTY_SAVED_NWC,
  homeCommunity,
  tradeCommunity,
  fiatCurrency,
  claimAndPayout,
  confirmClaimEcashExport,
  claimTarget = "lightning",
  probeFederation,
  onClose,
}: ClaimPayoutModalProps) {
  const [savedDestinations, setSavedDestinations] = useState(initialDestinations);
  const [savedNwcConnections, setSavedNwcConnections] = useState(initialConnections);
  const autoCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unmountedRef = useRef(false);
  useEffect(() => () => {
    unmountedRef.current = true;
    if (autoCloseTimerRef.current) {
      clearTimeout(autoCloseTimerRef.current);
      autoCloseTimerRef.current = null;
    }
  }, []);
  useEffect(() => setSavedDestinations(initialDestinations), [initialDestinations]);
  useEffect(() => setSavedNwcConnections(initialConnections), [initialConnections]);
  useEffect(() => {
    const refresh = () => { setSavedDestinations(listPayoutDestinations()); setSavedNwcConnections(listSavedNwcConnections()); };
    window.addEventListener("chama:saved-wallets", refresh);
    return () => window.removeEventListener("chama:saved-wallets", refresh);
  }, []);

  const { t } = useT();
  const federation = federationName || t("claim.yourFederation");
  const [pegOutFeeSats, setPegOutFeeSats] = useState<number>();
  useEffect(() => {
    let cancelled = false;
    setPegOutFeeSats(undefined);
    if (getOnchainInfo) void getOnchainInfo().then(info => {
      if (!cancelled && Number.isSafeInteger(info.pegOutFeeSats) && info.pegOutFeeSats >= 0) setPegOutFeeSats(info.pegOutFeeSats);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [getOnchainInfo, federation]);
  // E1.1: quote from the premium-reduced amount. The full claim still
  // lands in the wallet; the gap (insurance + unspent fee reserve) stays
  // behind for the settle-time premium sweep.
  const effectiveMsats = Math.max(0, payoutMsats - Math.max(0, Math.floor(premiumMsats)));
  const insuranceSats = Math.floor(Math.max(0, Math.floor(premiumMsats)) / 1000);
  const payoutSats = claimPayoutSats(effectiveMsats, claimTarget);
  const reserveSats = claimPayoutReserveSats(effectiveMsats, claimTarget);
  // The bearer-note export is picked INSIDE the chooser, not at mount, so it
  // cannot ride `claimTarget` — which on a non-Fedi client is "lightning".
  // Quote it separately: a bearer note pays no outbound Lightning fee, so the
  // reserve baked into `payoutSats` is money the user actually gets.
  const ecashPayoutSats = claimPayoutSats(effectiveMsats, "ecash");
  const [gatewayChecking, setGatewayChecking] = useState(!!getLightningGatewayCount && claimTarget !== "ecash");
  const [gatewayCount, setGatewayCount] = useState<number | null>(null);
  useEffect(() => {
    if (!getLightningGatewayCount || claimTarget === "ecash") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    void Promise.race([getLightningGatewayCount(), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 8000); })])
      .catch(() => null).then(count => { clearTimeout(timer); if (!cancelled) { setGatewayCount(count); setGatewayChecking(false); } });
    return () => { cancelled = true; clearTimeout(timer); };
  }, []);
  const lightningReason = gatewayChecking ? t("fund.checkingGateways") : gatewayCount === 0 ? t("fund.noGateways") : undefined;
  const draft = useRef<CardDraft>({}).current;
  const [stage, setStage] = useState<Stage>({ kind: "picking" });
  const [payoutMethod, setPayoutMethod] = useState<PayoutMethod | null>(null);
  // Retry state: when a retryable terminal is up, the "Try again"
  // button toggles this to render the inline probing spinner.
  const [retryProbing, setRetryProbing] = useState(false);
  // Stashed dispatch args. Set when the picker resolves; reused on
  // Try-again so the retry uses the exact same destination/save
  // semantics as the original attempt.
  const lastDispatchRef = useRef<DispatchArgs | null>(null);
  // External offramp redirects (Banxaas / Chapsmart / Bitika / Bitzed)
  // resolve through the registry. Hard-gating on post-CLAIM state happens
  // at the dispatching modal's mount boundary (this modal only opens after
  // a CLAIM is in flight), so by the time we render here the user already
  // has authority over the sats and external offramps are safe to offer.
  // Dedupe to one card per provider: Bitika is registered for both ke-kes
  // and ke-kes-bitsacco, so a Kenyan claim can match it twice (e.g. trade
  // ke-kes + home ke-kes-bitsacco, or the KES currency fallback). The list
  // is already sorted by reason/recommended, so keep the first match per id.
  const externalSwaps = (() => {
    if (!EXTERNAL_SWAPS_ENABLED) return [];
    const matches = getExternalSwapsForContext({ homeCommunity, tradeCommunity, fiatCurrency });
    const seen = new Set<string>();
    return matches.filter((m) => {
      if (m.provider.status !== "enabled") return false;
      if (seen.has(m.provider.id)) return false;
      seen.add(m.provider.id);
      return true;
    });
  })();
  // Tando is Kenya's lead cash-out: a native one-tap M-Pesa offramp via the
  // LUD-16 Lightning-Address payout path (`<phone>@bitcoin.co.ke`). It is
  // NOT a redirect and does NOT gate on EXTERNAL_SWAPS_ENABLED — it rides
  // the same payInvoice journal/double-pay guard as any other claim.
  const tandoEligible = isKenyaPayoutContext({ homeCommunity, tradeCommunity, fiatCurrency });

  // ChapSmart is Tanzania's lead cash-out — the Tando mirror. Native LUD-16
  // (`<phone>@chapsmart.com`), NOT a redirect; rides the same payInvoice
  // journal/double-pay guard. Mutually exclusive with tandoEligible (Kenya).
  const chapsmartEligible = isTanzaniaPayoutContext({ homeCommunity, tradeCommunity, fiatCurrency });

  // Strike is the easy US cash-out for existing Strike users: type your
  // username, Chama completes `<username>@strike.me`, pays that Lightning
  // Address. Strike converts to USD in their cash balance if they've set receive
  // currency to Cash (we can't flip that — we just show how-to). Independent
  // of EXTERNAL_SWAPS_ENABLED; rides the same payInvoice journal/double-pay
  // guard as any other claim.
  const strikeEligible = isUSPayoutContext({ homeCommunity, tradeCommunity, fiatCurrency });

  // Common dispatch helper — used by both the picker's first resolve
  // and the terminal retry path. Updates stage transitions and
  // schedules auto-close on success.
  const dispatchClaim = async (args: DispatchArgs) => {
    setStage({ kind: "running", phase: { kind: "claiming" } });
    let terminal: ClaimAndPayoutTerminal;
    try {
      terminal = await claimAndPayout(escrowId, {
        bolt11: args.bolt11,
        onchainAddress: args.onchainAddress,
        payoutKind: args.payoutKind,
        // E1.1: the onchain path pays exactly this figure, and the LN
        // growth/cover checks are ≥-thresholds — so the reduced amount is
        // correct on every target (the ecash branch ignores it).
        expectedDeltaMsats: effectiveMsats,
        saveAfter: args.saveAfter,
        addressUsed: args.addressUsed,
        onPhase: (phase) => setStage({ kind: "running", phase }),
      });
    } catch (e: any) {
      terminal = {
        kind: "claim-bridge-threw",
        error: e?.message || t("claim.errClaimCouldNotStart"),
      };
    }
    setStage({ kind: "terminal", terminal });
    if (terminal.kind === "done") {
      if (args.saveNwcAfter && args.nwcConnectionString) {
        try { addOrTouchSavedNwcConnection(args.nwcConnectionString); } catch {}
      }
      // Auto-close on success after a brief celebratory beat.
      if (!unmountedRef.current) {
        if (autoCloseTimerRef.current) clearTimeout(autoCloseTimerRef.current);
        autoCloseTimerRef.current = setTimeout(() => {
          autoCloseTimerRef.current = null;
          if (!unmountedRef.current) onClose(terminal);
        }, 1500);
      }
    }
  };

  useEffect(() => {
    if (claimTarget !== "ecash") return;
    if (stage.kind !== "picking") return;
    if (lastDispatchRef.current) return;
    lastDispatchRef.current = {
      // Fedi-internal is intercepted before payout dispatch. In a normal
      // browser, payoutKind selects the crash-safe direct bearer-note export
      // instead of falling through to the forbidden browser-wallet reissue.
      bolt11: "ecash-export",
      payoutKind: "ecash",
      saveAfter: false,
    };
    void dispatchClaim(lastDispatchRef.current);
  }, [claimTarget, stage.kind]);

  const resolveDestination = (bolt11: string, opts: {
    saveAfter: boolean;
    addressUsed?: string;
    nwcConnectionString?: string;
    saveNwcAfter?: boolean;
  }) => {
    // Jet (Oct 26): an address that just returned an invoice is real, so keep
    // it now. Saving only after the payout settled lost it whenever the
    // claim failed or timed out, and it had to be typed again. Saving never
    // moves sats and its failure never stops the claim.
    if (opts.saveAfter && opts.addressUsed) {
      try { addOrTouchPayoutDestination(opts.addressUsed); } catch {}
    }
    lastDispatchRef.current = {
      bolt11,
      saveAfter: opts.saveAfter,
      addressUsed: opts.addressUsed,
      nwcConnectionString: opts.nwcConnectionString,
      saveNwcAfter: opts.saveNwcAfter,
    };
    // Fire-and-forget — dispatchClaim manages its own stage
    // transitions and terminal handling.
    void dispatchClaim(lastDispatchRef.current);
  };

  // v1.2.5: claim-side NWC quick-pick. Mirrors the funding modal's
  // saved-NWC top-level button — one tap on a saved wallet, the
  // confirmed chooser action resolves an invoice via NWC's make_invoice, then dispatches
  // the claim. The spinner appears immediately so the user sees that
  // something is happening during the relay round-trip.
  const dispatchSavedWalletClaim = async (destination: PayoutDestination) => {
    setStage({ kind: "resolving" });
    let invoice: string;
    try {
      invoice = await resolveReceiveCode(destination.address, payoutSats);
    } catch (e: any) {
      setStage({ kind: "destination-failed", error: lnurlUnreachableText(e) ?? (e?.message || t("claim.errResolveDestination")) });
      return;
    }
    resolveDestination(invoice, { saveAfter: true, addressUsed: destination.address });
  };

  const dispatchSavedNwcClaim = async (connection: SavedNwcConnection) => {
    setStage({ kind: "resolving" });
    let invoice: string;
    try {
      invoice = await resolveNwcConnectionToInvoice(
        connection.connectionString,
        payoutSats,
        { description: "Chama claim payout" },
      );
    } catch (e: any) {
      // NWC wallet refused or couldn't issue the invoice — surface
      // through the standard terminal panel so the user can retry or
      // pick a different destination.
      setStage({ kind: "destination-failed", error: e?.message || t("claim.errNwcNoInvoice") });
      return;
    }
    // Touch the saved row (bumps lastUsedAt) — same UX as
    // DestinationPicker's saved-NWC branch.
    try { addOrTouchSavedNwcConnection(connection.connectionString); } catch {}
    resolveDestination(invoice, {
      saveAfter: false,
      nwcConnectionString: connection.connectionString,
      saveNwcAfter: false,
    });
  };

  // Saved Strike opens the guided Strike picker with the saved username
  // prefilled. We deliberately do not auto-send from the chooser: Cash receive
  // is load-bearing for "USD offboard", so the user should see and confirm it.
  const openSavedStrikeClaim = (address: string) => {
    setPayoutMethod({ kind: "strike", initialAddress: address });
  };

  const resolveOnchainAddress = (address: string) => {
    lastDispatchRef.current = {
      onchainAddress: address,
      saveAfter: false,
    };
    void dispatchClaim(lastDispatchRef.current);
  };

  const dispatchEcashClaim = () => {
    lastDispatchRef.current = {
      payoutKind: "ecash",
      bolt11: "ecash-export",
      saveAfter: false,
    };
    void dispatchClaim(lastDispatchRef.current);
  };

  // Terminal retry handler. Two-step per Q2: probe first, then
  // re-dispatch only on probe success. Stays on terminal with updated
  // error if the probe still fails.
  const handleClaimRetry = async () => {
    const args = lastDispatchRef.current;
    if (!args) return;
    setRetryProbing(true);
    try {
      const probe = await probeFederation();
      if (!probe.ok) {
        setStage({
          kind: "terminal",
          terminal: {
            kind: "claim-bridge-threw",
            error: probe.error || t("claim.errFederationUnreachable"),
          },
        });
        return;
      }
      // Probe succeeded — re-dispatch from scratch. dispatchClaim
      // moves stage off the terminal as its first act.
      await dispatchClaim(args);
    } finally {
      setRetryProbing(false);
    }
  };

  if (stage.kind === "terminal" && stage.terminal.kind === "ecash-ready") {
    const ready = stage.terminal;
    return (
      <EcashExportModal
        balanceMsats={ready.amountMsats}
        federationLabel={tradeCommunity ?? homeCommunity ?? t("claim.yourFederation")}
        spendNotes={async () => ready.notes}
        preset={{
          notes: ready.notes,
          amountMsats: ready.amountMsats,
          headline: t("claim.ecashReadyHeadline"),
          body: t("claim.ecashReadyBody"),
          onConfirmCleared: async () => {
            await confirmClaimEcashExport(escrowId);
          },
        }}
        onBack={() => { setStage({ kind: "picking" }); setPayoutMethod(null); }}
        closeAfterConfirm={() => onClose({ kind: "done" })}
        onClose={() => onClose(undefined)}
      />
    );
  }

  // Stage 1: DestinationPicker. The shell handles all three tiers
  // internally. We pass amountSats so the LNURL resolver requests an
  // invoice of exactly the right size.
  if (stage.kind === "picking") {
    if (claimTarget === "ecash") {
      return (
        <div
          style={{
            position: "fixed", inset: 0, background: "#000c", zIndex: 9998,
            display: "flex", alignItems: "center", justifyContent: "center",
            padding: 16, animation: "fadeIn 0.2s ease",
          }}
        />
      );
    }

    if (!payoutMethod) {
      const savedStrikeDestinations = savedDestinations.filter((d) =>
        isStrikeLightningAddress(d.address),
      );
      return (
        <ClaimMethodChooser federationName={federation} pegOutFeeSats={pegOutFeeSats}
          draft={draft}
          lightningReason={lightningReason}
          payoutSats={payoutSats}
          ecashPayoutSats={ecashPayoutSats}
          externalSwaps={externalSwaps}
          tandoEligible={tandoEligible}
          chapsmartEligible={chapsmartEligible}
          strikeEligible={strikeEligible}
          cashOutCurrency={fiatCurrency?.trim().toUpperCase()
            || getCommunityBySlug(tradeCommunity ?? homeCommunity ?? "")?.currency
            || (tandoEligible ? "KES" : chapsmartEligible ? "TZS" : strikeEligible ? "USD" : externalSwaps[0]?.provider.currency ?? "")}
          savedWalletDestinations={savedDestinations.filter(d => !isStrikeLightningAddress(d.address) && !isTandoLightningAddress(d.address) && !isChapsmartLightningAddress(d.address))}
          savedStrikeDestinations={savedStrikeDestinations}
          savedNwcConnections={savedNwcConnections}
          onSelect={setPayoutMethod}
          onSelectEcash={dispatchEcashClaim}
          onSelectSandboxWallet={isSimModeOn()
            ? () => resolveDestination(sandboxClaimInvoice(payoutSats), { saveAfter: false })
            : undefined}
          onSelectSavedStrike={openSavedStrikeClaim}
          onSelectSavedNwc={dispatchSavedNwcClaim}
          onSelectSavedWallet={dispatchSavedWalletClaim}
          onCancel={() => onClose(undefined)}
        />
      );
    }

    if (payoutMethod.kind === "tando") {
      return (
        <TandoMpesaPicker
          draft={draft}
          payoutSats={payoutSats}
          reserveSats={reserveSats}
          savedDestinations={savedDestinations}
          onResolve={(bolt11, address) =>
            resolveDestination(bolt11, { saveAfter: true, addressUsed: address })}
          onBack={() => setPayoutMethod(null)}
          onCancel={() => onClose(undefined)}
        />
      );
    }

    if (payoutMethod.kind === "chapsmart") {
      return (
        <ChapsmartMpesaPicker
          draft={draft}
          payoutSats={payoutSats}
          reserveSats={reserveSats}
          savedDestinations={savedDestinations}
          onResolve={(bolt11, address) =>
            resolveDestination(bolt11, { saveAfter: true, addressUsed: address })}
          onBack={() => setPayoutMethod(null)}
          onCancel={() => onClose(undefined)}
        />
      );
    }

    if (payoutMethod.kind === "strike") {
      return (
        <StrikeUsdPicker
          draft={draft}
          payoutSats={payoutSats}
          reserveSats={reserveSats}
          savedDestinations={savedDestinations}
          initialAddress={payoutMethod.initialAddress}
          onResolve={(bolt11, address) =>
            resolveDestination(bolt11, { saveAfter: true, addressUsed: address })}
          onBack={() => setPayoutMethod(null)}
          onCancel={() => onClose(undefined)}
        />
      );
    }

    if (payoutMethod.kind === "external") {
      return (
        <ExternalSwapRedirectPicker
          draft={draft}
          match={payoutMethod.match}
          payoutSats={payoutSats}
          reserveSats={reserveSats}
          onResolve={(bolt11) => resolveDestination(bolt11, { saveAfter: false })}
          onBack={() => setPayoutMethod(null)}
          onCancel={() => onClose(undefined)}
        />
      );
    }

    if (payoutMethod.kind === "onchain") {
      return (
        <OnchainPayoutPicker federationName={federation} pegOutFeeSats={pegOutFeeSats}
          draft={draft}
          payoutSats={payoutSats}
          onResolve={resolveOnchainAddress}
          onBack={() => setPayoutMethod(null)}
          onCancel={() => onClose(undefined)}
        />
      );
    }

    // payoutMethod.kind === "lightning"
    return (
      <DestinationPicker
        holdToSend={CLAIM_HOLD_IN_SHEET}
        draft={draft}
        onBack={() => setPayoutMethod(null)}
        amountSats={payoutSats}
        initialAddress={payoutMethod.kind === "lightning" ? payoutMethod.initialAddress : undefined}
        savedDestinations={savedDestinations}
        savedNwcConnections={savedNwcConnections}
        title={t("claim.claimYourSats")}
        subtitle={(destinationKnown) => (
          <>
            {!destinationKnown && t("claim.sendToWalletAfter")}
            {reserveSats > 0 && (
              <>
                {!destinationKnown && ". "}{t("claim.feeReserveBefore")} <BitcoinAmount sats={reserveSats} size={T.fs.secondary} gap={4} glyphScale={1.18} color={T.muted} glyphColor={T.muted} /> {t("claim.feeReserveAfter")}
              </>
            )}
            {insuranceSats > 0 && (
              <>
                {" "}{t("claim.insuranceBefore")} <BitcoinAmount sats={insuranceSats} size={T.fs.secondary} gap={4} glyphScale={1.18} color={T.muted} glyphColor={T.muted} /> {t("claim.insuranceAfter")}
              </>
            )}
          </>
        )}
        onResolve={resolveDestination}
        onCancel={() => onClose(undefined)}
      />
    );
  }

  // Stage 2/3: post-picker frame — running or terminal. Same modal
  // shell as DestinationPicker, different content.
  return (
    <div
      onClick={() => {
        // Only allow click-outside to dismiss when terminal (not while
        // claim+payout is in flight — closing mid-flow can't actually
        // cancel the dispatch and would leave the user confused).
        if (stage.kind === "terminal") onClose(stage.terminal);
        else if (stage.kind === "destination-failed") onClose(undefined);
      }}
      style={{
        position: "fixed", inset: 0, background: "#000c", zIndex: 9998,
        display: "flex", alignItems: "center", justifyContent: "center",
        padding: 16, animation: "fadeIn 0.2s ease",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: T.surface, border: `1px solid ${T.line}`, borderRadius: T.rSheet,
          padding: 24, maxWidth: 440, width: "100%",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 16 }}>
          <div>
            {/* v7 redesign (canvas "Claim"): "Ready to collect" over the
                amount at amount size — 40px+ on phones. */}
            <div style={{ fontSize: T.fs.secondary, color: T.attnInk, fontFamily: T.sans, fontWeight: 700, marginBottom: 4 }}>
              {t("claim.claimKicker")}
            </div>
            <div style={{ color: T.ink, fontFamily: T.sans, lineHeight: 1.1 }}>
              <BitcoinAmount sats={payoutSats} size={T.fs.amount} gap={6} glyphScale={0.9} color={T.ink} glyphColor={T.ink2} />
            </div>
          </div>
          <CardBack disabled={(stage.kind !== "terminal" && stage.kind !== "destination-failed") || retryProbing}
            onClick={() => { if (stage.kind === "destination-failed") { setStage({ kind: "picking" }); setPayoutMethod(null); return; }
              if (stage.kind !== "terminal") return;
              if (stage.terminal.kind === "done" || stage.terminal.kind === "payout-confirming") onClose(stage.terminal);
              else { setStage({ kind: "picking" }); setPayoutMethod(null); } }} />
        </div>

        {stage.kind === "resolving" && (
          <div role="status" data-claim-resolving style={{ padding: "32px 16px", textAlign: "center", background: T.purpleDim, border: `1px solid ${T.purple}44`, borderRadius: T.r }}>
            <div style={{ width: 10, height: 10, borderRadius: "50%", background: T.purple, animation: "pulse 1.4s ease-in-out infinite", margin: "0 auto 12px" }} />
            <div style={{ fontSize: T.fs.secondary, fontWeight: 600, color: T.purple, fontFamily: T.sans }}>{t("claim.phaseAskingWallet")}</div>
            <div style={{ fontSize: T.fs.secondary, color: T.ink2, fontFamily: T.sans, marginTop: 8, lineHeight: 1.5 }}>{t(notPaidYetKey(claimAlreadyPublished))}</div>
          </div>
        )}
        {stage.kind === "destination-failed" && (
          <div data-claim-destination-failed>
            <div role="alert" style={{ padding: "24px 16px", textAlign: "center", background: T.amberDim, border: `1px solid ${T.amber}44`, borderRadius: T.r, marginBottom: 12 }}>
              <div style={{ fontSize: T.fs.body, fontWeight: 700, color: T.ink, fontFamily: T.sans, marginBottom: 8 }}>{t("claim.titleWalletNoInvoice")}</div>
              <div style={{ fontSize: T.fs.secondary, color: T.ink, fontFamily: T.sans, lineHeight: 1.5, overflowWrap: "anywhere" }}>{stage.error}</div>
              <div style={{ fontSize: T.fs.secondary, color: T.ink2, fontFamily: T.sans, lineHeight: 1.5, marginTop: 8 }}>{t(notPaidYetKey(claimAlreadyPublished))}</div>
            </div>
            <PaymentButton onClick={() => { setStage({ kind: "picking" }); setPayoutMethod(null); }}>{t("claim.chooseAnotherWallet")}</PaymentButton>
            <button type="button" onClick={() => onClose(undefined)} style={{ width: "100%", marginTop: 10, minHeight: 48, borderRadius: T.rs, background: T.surface, border: `1px solid ${T.line}`, color: T.ink, fontFamily: T.sans, fontSize: T.fs.secondary, fontWeight: 700, cursor: "pointer" }}>{t("common.close")}</button>
          </div>
        )}
        {stage.kind === "running" && (
          <RunningPanel
            phase={stage.phase}
            payoutMethod={payoutMethod}
            // v3.5.1 claim-hang: a delayed escape so a stalled redeem/payout
            // (e.g. a cross-fed claim) is never a dead-end. Closing does not
            // cancel the in-flight claim — it is published and the notes are
            // stashed, so boot-drain + the recovery banner reconcile the
            // sats — it only frees the user from the spinner.
            onEscape={() => onClose(undefined)}
          />
        )}

        {stage.kind === "terminal" && stage.terminal.kind === "payout-failed" && onWithdrawEcash && lastDispatchRef.current?.payoutKind !== "ecash" &&
          <PaymentButton onClick={onWithdrawEcash}>{t("claim.ecashMethod")}</PaymentButton>}
        {stage.kind === "terminal" && (
          <TerminalPanel
            terminal={stage.terminal}
            payoutMethod={payoutMethod}
            retryProbing={retryProbing}
            recoveryCtaWorthwhile={payoutSats >= MATERIAL_RECOVERY_MIN_SATS}
            onRetry={handleClaimRetry}
            onClose={() => onClose(stage.terminal)}
          />
        )}
      </div>
    </div>
  );
}

export function ClaimMethodChooser({
  federationName, pegOutFeeSats,
  draft,
  lightningReason,
  payoutSats,
  ecashPayoutSats,
  externalSwaps,
  tandoEligible,
  chapsmartEligible,
  strikeEligible,
  savedStrikeDestinations,
  savedWalletDestinations, cashOutCurrency,
  savedNwcConnections,
  onSelect,
  onSelectEcash,
  onSelectSandboxWallet,
  onSelectSavedStrike,
  onSelectSavedNwc,
  onSelectSavedWallet,
  onCancel,
}: {
  draft?: CardDraft;
  federationName?: string;
  pegOutFeeSats?: number;
  lightningReason?: string;
  /** The headline quote, net of the outbound Lightning fee reserve — right for
   *  every method on this screen EXCEPT the bearer-note export. */
  payoutSats: number;
  /** The bearer-note export's quote: the full amount, because no Lightning hop
   *  happens. Shown on the ecash card whenever it differs from the headline,
   *  so a 123 sat note never advertises itself as 119. */
  ecashPayoutSats: number;
  externalSwaps: ExternalSwapMatch[];
  /** Kenya context — surface the native one-tap Tando M-Pesa offramp as
   *  the lead cash-out card. Independent of the external-swap registry. */
  tandoEligible: boolean;
  /** Tanzania context — surface the native one-tap ChapSmart M-Pesa offramp
   *  as the lead cash-out card (the Tando mirror). */
  chapsmartEligible: boolean;
  /** US / USD context — surface Strike for existing users: type username,
   *  we complete @strike.me and pay that Lightning Address. */
  strikeEligible: boolean;
  /** Previously-used Strike addresses (from payout destinations). Shown as
   *  NWC-style CLAIM → quick-picks when strikeEligible. */
  cashOutCurrency: string;
  savedWalletDestinations: PayoutDestination[];
  savedStrikeDestinations: PayoutDestination[];
  /** v1.2.5: saved NWC connections, promoted to top-level quick-pick
   *  buttons here just like AtomicFundingModal does on the funding
   *  side. A returning user with a saved wallet can claim straight
   *  to it after selection — no detour through LN → DestinationPicker. */
  savedNwcConnections: SavedNwcConnection[];
  onSelect: (method: PayoutMethod) => void;
  onSelectEcash: () => void;
  /** Sim/sandbox builds only: settle the claim into the mock wallet in one
   *  tap. Lightning-address claims do a real LNURL fetch and the ecash export
   *  waits for a real Fedi import, so neither completes against a sim wallet;
   *  this feeds a sim invoice through the ordinary dispatch path instead.
   *  Undefined in every real-money build, so the button never renders there. */
  onSelectSandboxWallet?: () => void;
  onSelectSavedStrike: (address: string) => void;
  onSelectSavedNwc: (connection: SavedNwcConnection) => void;
  onSelectSavedWallet: (destination: PayoutDestination) => void;
  onCancel: () => void;
}) {
  const { t } = useT();
  const [rail, setRail] = useCardDraft<PaymentRail>(draft, "rail", "lightning");
  const [walletDestinations, setWalletDestinations] = useState(savedWalletDestinations);
  const [walletConnections, setWalletConnections] = useState(savedNwcConnections);
  useEffect(() => setWalletDestinations(savedWalletDestinations), [savedWalletDestinations]);
  useEffect(() => setWalletConnections(savedNwcConnections), [savedNwcConnections]);
  const [selected, setSelected] = useState<{ kind: "address"; wallet: PayoutDestination } | { kind: "nwc"; wallet: SavedNwcConnection } | null>(null);
  useEffect(() => { if (lightningReason && lightningReason !== t("fund.checkingGateways")) setRail("ecash"); }, [lightningReason]);
  // Single-column layout once external swaps or native offramps are
  // surfaced (they have taller cards with flag + status badge); two-column
  // when only the built-in Lightning + Onchain methods are available.
  const hasTallCards = externalSwaps.length > 0 || tandoEligible || chapsmartEligible || strikeEligible;
  const methodGridColumns = hasTallCards ? "1fr" : "1fr 1fr";
  const methodMinHeight = hasTallCards ? 92 : 118;
  const showSavedStrike = strikeEligible && savedStrikeDestinations.length > 0;

  return (
    <div
      onClick={onCancel}
      style={{
        position: "fixed", inset: 0, background: "#000c", zIndex: 9998,
        display: "flex", alignItems: "center", justifyContent: "center",
        padding: 16, animation: "fadeIn 0.2s ease",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: T.card, border: `1px solid ${T.borderHi}`,
          borderRadius: T.r, padding: "20px 16px", maxWidth: 420, width: "100%", maxHeight: "92dvh", overflowY: "auto", boxSizing: "border-box",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 16 }}>
          <CardBack onClick={onCancel} />
          <div>
            <div style={{ fontSize: T.fs.secondary, color: T.muted, fontFamily: T.sans, marginBottom: 4 }}>
              {t("claim.claimKicker")}
            </div>
            <div style={{ fontSize: 22, fontWeight: 700, color: T.text, fontFamily: T.sans,}}>
              <TradeAmount msats={(rail === "ecash" ? ecashPayoutSats : payoutSats) * 1000} size={22} interactive />
            </div>
          </div>
        </div>
        <div style={{
          fontSize: T.fs.secondary, color: T.muted, fontFamily: T.sans,
          lineHeight: 1.5, marginBottom: 12,
        }}>
          {t("claim.chooseWhere")}
        </div>

        {(walletConnections.length > 0 || walletDestinations.length > 0) && (
          <section aria-label={t("claim.yourWallets")} style={{ marginBottom: 16 }}>
            <h3 style={{ color: T.text, fontFamily: T.sans, fontSize: 14 }}>{t("claim.yourWallets")}</h3>
            <div style={{ display: "grid", gap: 6 }}>
              {walletDestinations.map(destination => <SavedWalletRow key={destination.id}
                label={walletName(destination)} detail={displayPayoutDestination(destination.address)} disabled={!!lightningReason}
                selected={selected?.kind === "address" && selected.wallet.id === destination.id}
                onSelect={() => { setRail("lightning"); setSelected({ kind: "address", wallet: destination }); }} />)}
              {walletConnections.map(connection => <SavedWalletRow key={connection.id}
                label={connection.label} detail={displayNwcConnection(connection)} disabled={!!lightningReason}
                selected={selected?.kind === "nwc" && selected.wallet.id === connection.id}
                onSelect={() => { setRail("lightning"); setSelected({ kind: "nwc", wallet: connection }); }} />)}
            </div>
            {lightningReason && <p role="status" style={{ color: T.muted, fontSize: 12 }}>{lightningReason}</p>}
          </section>
        )}

        {onSelectSandboxWallet && (
          <PaymentButton tier="primary" style={{ width: "100%", marginBottom: 12 }} onClick={onSelectSandboxWallet}>
            {t("claim.sandboxKeep")}
          </PaymentButton>
        )}
        <PaymentRails onchainContext={{kind:"withdrawal", federation:federationName || t("claim.yourFederation"), pegOutFeeSats}} rail={rail} disabledReasons={{ lightning: lightningReason }} onSelect={setRail} />
        <p style={{ color: T.muted, fontSize: 12, lineHeight: 1.5 }}>{t("claim.railTiming")}</p>
        {/* Option b: this button PAYS when it collects as ecash or sends to the
            selected saved wallet — then it is a hold. Otherwise it only opens
            a form (on-chain, Lightning options), which stays a plain tap. */}
        {CLAIM_HOLD_IN_SHEET && (rail === "ecash" || rail === "lightning" && selected) ? (
          <div style={{ marginBottom: 12 }}>
            <HoldToConfirm disabled={rail === "lightning" && !!lightningReason}
              onConfirm={() => rail === "ecash" ? onSelectEcash() : rail === "lightning" && selected ? selected.kind === "address" ? onSelectSavedWallet(selected.wallet) : onSelectSavedNwc(selected.wallet) : onSelect({ kind: rail })}
              label={rail === "ecash" || !selected ? t("claim.ecashMethod") : t("claim.holdToSend", { amount: payoutSats.toLocaleString() })}
              hint={t("common.holdToConfirm")} armedLabel={t("common.holdArmed")} />
            {rail === "lightning" && selected && <ClaimHoldDestination destination={selected.kind === "address" ? walletName(selected.wallet) : selected.wallet.label} />}
          </div>
        ) : (
        <PaymentButton disabled={rail === "lightning" && !!lightningReason} tier={rail === "ecash" ? "primary" : "raised"} style={{ width: "100%", marginBottom: 12 }} onClick={() => rail === "ecash" ? onSelectEcash() : rail === "lightning" && selected ? selected.kind === "address" ? onSelectSavedWallet(selected.wallet) : onSelectSavedNwc(selected.wallet) : onSelect({ kind: rail })}>
          {rail === "ecash" ? t("claim.ecashMethod") : rail === "onchain" ? t("claim.pasteBitcoin") : selected ? t("claim.sendTo", { amount: payoutSats.toLocaleString(), destination: selected.kind === "address" ? walletName(selected.wallet) : selected.wallet.label }) : t("claim.lightningOptions")}
        </PaymentButton>
        )}
        {rail === "lightning" && selected && <PaymentButton disabled={!!lightningReason} onClick={() => onSelect({ kind: "lightning" })} style={{ width: "100%", marginBottom: 12 }}>{t("claim.lightningOptions")}</PaymentButton>}
        {hasTallCards && <section aria-label={t("claim.cashOutCurrency", { currency: cashOutCurrency })}>
        <h3 style={{ fontSize: 14, color: T.text, fontFamily: T.sans }}>{t("claim.cashOutCurrency", { currency: cashOutCurrency })}</h3>
        {lightningReason && <p role="status" style={{ color: T.muted, fontSize: 12 }}>{lightningReason}</p>}
        {/* Saved Strike — opens the guided cash-out picker prefilled, rather
            than auto-sending past the Cash receive confirmation. */}
        {showSavedStrike && (
          <div style={{ marginBottom: 12 }}>
            <div style={{
              fontSize: 9, color: T.green, fontFamily: T.mono,
              letterSpacing: 1, marginBottom: 6, fontWeight: 800,
            }}>
              {t("claim.savedStrike")}
            </div>
            <div style={{ display: "grid", gap: 6 }}>
              {savedStrikeDestinations.map((dest) => {
                const handle = strikeUsernameFromAddress(dest.address) ?? dest.address;
                return (
                  <button
                    key={dest.id}
                    disabled={!!lightningReason}
                    onClick={() => onSelectSavedStrike(dest.address)}
                    style={{
                      width: "100%", padding: "12px 14px", borderRadius: T.r,
                      background: T.greenDim, border: `1px solid ${T.green}66`,
                      color: T.text, fontFamily: T.sans, fontSize: T.fs.secondary,
                      cursor: lightningReason ? "not-allowed" : "pointer", opacity: lightningReason ? 0.5 : 1, display: "flex",
                      justifyContent: "space-between", alignItems: "center",
                      gap: 12,
                    }}
                  >
                    <span style={{
                      overflow: "hidden", textOverflow: "ellipsis",
                      whiteSpace: "nowrap", fontWeight: 600,
                    }}>
                      @{handle}
                    </span>
                    <span style={{
                      color: T.green, flexShrink: 0, fontSize: 9,
                      fontWeight: 800, letterSpacing: 1,
                    }}>
                      {t("claim.openArrow")}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}


        <div style={{ display: "grid", gridTemplateColumns: methodGridColumns, gap: 10 }}>

          {/* Tando — Kenya's lead cash-out. Native one-tap M-Pesa offramp
              (LUD-16 Lightning Address `<phone>@bitcoin.co.ke`), not a
              redirect. Rendered first for Kenyan claims. */}
          {tandoEligible && (
            <button
              disabled={!!lightningReason}
                    onClick={() => onSelect({ kind: "tando" })}
              style={{
                minHeight: methodMinHeight, padding: 12, borderRadius: T.r,
                background: T.greenDim, border: `1px solid ${T.green}66`,
                color: T.text, cursor: lightningReason ? "not-allowed" : "pointer", opacity: lightningReason ? 0.5 : 1, textAlign: "left",
              }}
            >
              <div style={{
                display: "flex", alignItems: "center", justifyContent: "space-between",
                gap: 10, marginBottom: 8,
              }}>
                <span style={{ fontSize: 20 }}>🇰🇪</span>
                <span style={{
                  fontSize: T.fs.secondary, fontFamily: T.sans, color: T.green,
                  border: `1px solid ${T.green}55`, borderRadius: 4,
                  padding: "2px 6px",
                }}>
                  {t("claim.oneTap")}
                </span>
              </div>
              <div style={{
                fontSize: T.fs.secondary, fontWeight: 800, color: T.green,
                fontFamily: T.sans, marginBottom: 6,
              }}>
                M-Pesa · KES
              </div>
              <div style={{ fontSize: 10, color: T.muted, fontFamily: T.mono, lineHeight: 1.45 }}>
                {t("claim.tandoCardBlurb")}
              </div>
            </button>
          )}
          {/* ChapSmart — Tanzania's lead cash-out. Native one-tap M-Pesa
              offramp (LUD-16 Lightning Address `<phone>@chapsmart.com`), not a
              redirect. The Tando mirror; rendered first for Tanzanian claims. */}
          {chapsmartEligible && (
            <button
              disabled={!!lightningReason}
                    onClick={() => onSelect({ kind: "chapsmart" })}
              style={{
                minHeight: methodMinHeight, padding: 12, borderRadius: T.r,
                background: T.greenDim, border: `1px solid ${T.green}66`,
                color: T.text, cursor: lightningReason ? "not-allowed" : "pointer", opacity: lightningReason ? 0.5 : 1, textAlign: "left",
              }}
            >
              <div style={{
                display: "flex", alignItems: "center", justifyContent: "space-between",
                gap: 10, marginBottom: 8,
              }}>
                <span style={{ fontSize: 20 }}>🇹🇿</span>
                <span style={{
                  fontSize: T.fs.secondary, fontFamily: T.sans, color: T.green,
                  border: `1px solid ${T.green}55`, borderRadius: 4,
                  padding: "2px 6px",
                }}>
                  {t("claim.oneTap")}
                </span>
              </div>
              <div style={{
                fontSize: T.fs.secondary, fontWeight: 800, color: T.green,
                fontFamily: T.sans, marginBottom: 6,
              }}>
                M-Pesa · TZS
              </div>
              <div style={{ fontSize: T.fs.secondary, color: T.muted, fontFamily: T.sans, lineHeight: 1.45 }}>
                {t("claim.chapsmartCardBlurb")}
              </div>
            </button>
          )}
          {/* Strike — guided USD cash-out through username@strike.me. */}
          {strikeEligible && (
            <button
              disabled={!!lightningReason}
                    onClick={() => onSelect({ kind: "strike" })}
              style={{
                minHeight: methodMinHeight, padding: 12, borderRadius: T.r,
                background: T.greenDim, border: `1px solid ${T.green}66`,
                color: T.text, cursor: lightningReason ? "not-allowed" : "pointer", opacity: lightningReason ? 0.5 : 1, textAlign: "left",
              }}
            >
              <div style={{
                display: "flex", alignItems: "center", justifyContent: "space-between",
                gap: 10, marginBottom: 8,
              }}>
                <span style={{ fontSize: 20 }}>🇺🇸</span>
                <span style={{
                  fontSize: T.fs.secondary, fontFamily: T.sans, color: T.green,
                  border: `1px solid ${T.green}55`, borderRadius: 4,
                  padding: "2px 6px",
                }}>
                  {showSavedStrike ? t("claim.badgeNew") : t("claim.badgeCash")}
                </span>
              </div>
              <div style={{
                fontSize: T.fs.secondary, fontWeight: 800, color: T.green,
                fontFamily: T.sans, marginBottom: 6,
              }}>
                {t("claim.cashOutStrike")}
              </div>
              <div style={{ fontSize: T.fs.secondary, color: T.muted, fontFamily: T.sans, lineHeight: 1.45 }}>
                {showSavedStrike
                  ? t("claim.strikeUseDifferent")
                  : t("claim.strikeCardBlurb")}
              </div>
            </button>
          )}
          {/* External offramp redirects (e.g. Bitika for Kenya) sit above
              the built-in Lightning/Onchain methods — local cash-out is the
              headline action for these markets. */}
          {externalSwaps.map((match) => {
            const provider = match.provider;
            const isLive = provider.status === "enabled";
            const recommended = provider.recommended === true;
            // Recommended providers (Banxaas today) get a stronger
            // teal pill + "TOP PICK" badge. The rest use a neutral
            // teal border to stay consistent with the chooser's
            // colour vocabulary.
            const accentBg = recommended ? T.tealDim : T.surface;
            const accentBorder = recommended ? `${T.teal}66` : T.border;
            const titleColor = recommended ? T.teal : T.text;
            return (
              <button
                key={`${provider.id}|${provider.communitySlug}`}
                disabled={!!lightningReason}
                    onClick={() => onSelect({ kind: "external", match })}
                style={{
                  minHeight: methodMinHeight, padding: 12, borderRadius: T.r,
                  background: accentBg, border: `1px solid ${accentBorder}`,
                  color: T.text, cursor: lightningReason ? "not-allowed" : "pointer", opacity: lightningReason ? 0.5 : 1, textAlign: "left",
                }}
              >
                <div style={{
                  display: "flex", alignItems: "center", justifyContent: "space-between",
                  gap: 10, marginBottom: 8,
                }}>
                  <span style={{ fontSize: 20 }}>{provider.flagEmoji}</span>
                  <span style={{
                    fontSize: T.fs.secondary, fontFamily: T.sans,
                    color: isLive ? T.teal : T.amber,
                    border: `1px solid ${isLive ? T.teal : T.amber}55`,
                    borderRadius: 4, padding: "2px 6px",
                  }}>
                    {recommended ? t("claim.badgeTopPick") : (isLive ? t("claim.badgeLive") : t("claim.badgeSoon"))}
                  </span>
                </div>
                <div style={{
                  fontSize: T.fs.secondary, fontWeight: 800, color: titleColor,
                  fontFamily: T.sans, marginBottom: 6,
                }}>
                  {provider.displayName} · {provider.currency}
                </div>
                <div style={{
                  fontSize: T.fs.secondary, color: T.muted, fontFamily: T.sans,
                  lineHeight: 1.45,
                }}>
                  {(provider.blurbKey && t(provider.blurbKey)) || provider.blurb ||
                    t("claim.externalBlurbFallback", { provider: provider.displayName, currency: provider.currency })}
                </div>
              </button>
            );
          })}

        </div></section>}
      </div>
    </div>
  );
}

function normalizeBolt11Input(input: string): string {
  const trimmed = input.trim();
  return /^lightning:/i.test(trimmed)
    ? trimmed.slice("lightning:".length).trim()
    : trimmed;
}

function ExternalSwapRedirectPicker({
  draft,
  match,
  payoutSats,
  reserveSats,
  onResolve,
  onBack,
  onCancel,
}: {
  draft?: CardDraft;
  match: ExternalSwapMatch;
  payoutSats: number;
  reserveSats: number;
  onResolve: (bolt11: string) => void;
  onBack: () => void;
  onCancel: () => void;
}) {
  const { t } = useT();
  // Generic guided-redirect picker: open the provider's swap page,
  // let the user create a Lightning invoice on their side, paste it
  // back here, and route it through the normal claim+payout path.
  // Behaviour is identical for every entry in the registry; provider
  // identity only affects the copy and the URL.
  const provider: ExternalSwapProvider = match.provider;
  const availability: { country: { displayName: string; flagEmoji: string }; status: typeof provider.status } = {
    country: { displayName: provider.countryName, flagEmoji: provider.flagEmoji },
    status: provider.status,
  };
  const [invoice, setInvoice] = useCardDraft<string>(draft, `external-${match.provider.id}`, "");
  const normalizedInvoice = normalizeBolt11Input(invoice);
  const looksLikeBolt11 = /^ln(bc|bcrt|tb)[a-z0-9]+$/i.test(normalizedInvoice);
  const isLive = availability.status === "enabled";

  return (
    <div
      onClick={onCancel}
      style={{
        position: "fixed", inset: 0, background: "#000c", zIndex: 9998,
        display: "flex", alignItems: "center", justifyContent: "center",
        padding: 16, animation: "fadeIn 0.2s ease",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: T.card, border: `1px solid ${T.borderHi}`,
          borderRadius: T.r, padding: "20px 16px", maxWidth: 420, width: "100%", maxHeight: "92dvh", overflowY: "auto", boxSizing: "border-box",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 16 }}>
          <div>
            <div style={{ fontSize: T.fs.secondary, color: T.muted, fontFamily: T.sans, marginBottom: 4 }}>
              {t("claim.providerClaimKicker", { provider: provider.displayName })}
            </div>
            <div style={{ fontSize: 22, fontWeight: 700, color: T.text, fontFamily: T.sans,}}>
              <BitcoinAmount sats={payoutSats} size={22} gap={6} glyphScale={1.2} color={T.text} glyphColor={T.muted} />
            </div>
          </div>
          <CardBack onClick={onBack} />
        </div>

        <div style={{
          padding: "12px", borderRadius: T.r,
          background: T.tealDim, border: `1px solid ${T.teal}44`,
          color: T.text, marginBottom: 12,
        }}>
          <div style={{
            display: "flex", alignItems: "center", justifyContent: "space-between",
            gap: 10, marginBottom: 8,
          }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
              <span style={{ fontSize: 20 }}>{availability.country.flagEmoji}</span>
              <span style={{
                color: T.teal, fontFamily: T.sans, fontSize: T.fs.secondary,
                fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}>
                {availability.country.displayName}
              </span>
            </div>
            <span style={{
              flexShrink: 0, color: isLive ? T.green : T.amber,
              background: isLive ? T.greenDim : T.amberDim,
              border: `1px solid ${isLive ? T.green : T.amber}55`,
              borderRadius: 4, padding: "2px 6px",
              fontFamily: T.sans, fontSize: T.fs.secondary, fontWeight: 900,
            }}>
              {isLive ? t("claim.badgeLiveNow") : t("claim.badgeComingSoon")}
            </span>
          </div>
          <div style={{
            color: T.muted, fontFamily: T.sans, fontSize: T.fs.secondary,
            lineHeight: 1.5,
          }}>
            {isLive
              ? (
                  <>
                    {t("claim.externalLiveBodyBefore", { provider: provider.displayName, currency: provider.currency })} <BitcoinAmount sats={payoutSats} size={T.fs.secondary} gap={3} glyphScale={1.18} color={T.muted} glyphColor={T.muted} />{t("claim.externalLiveBodyAfter")}
                    {reserveSats > 0 && (
                      <>
                        {" "}{t("claim.feeReserveBefore")} <BitcoinAmount sats={reserveSats} size={T.fs.secondary} gap={3} glyphScale={1.18} color={T.muted} glyphColor={T.muted} /> {t("claim.feeReserveAfter")}
                      </>
                    )}
                  </>
                )
              : (
                  <>
                    {t("claim.externalSoonBody", { provider: provider.displayName })}
                  </>
                )}
          </div>
        </div>

        <button
          onClick={() => openExternalSwap(provider)}
          style={{
            width: "100%", padding: "12px 16px", borderRadius: T.rs,
            background: T.teal, border: `1px solid ${T.teal}`,
            color: T.bg, fontFamily: T.sans, fontSize: T.fs.secondary,
            fontWeight: 700, cursor: "pointer", marginBottom: 10,
          }}
        >
          {isLive
            ? t("claim.openProviderSwap", { provider: provider.displayName })
            : t("claim.checkProvider", { provider: provider.displayName })}
        </button>

        {isLive && (
          <>
            <textarea
              value={invoice}
              onChange={(e) => setInvoice(e.target.value)}
              placeholder="lnbc..."
              rows={3}
              style={{
                width: "100%", boxSizing: "border-box", resize: "vertical",
                minHeight: 74, padding: "10px 12px", borderRadius: T.rs,
                background: T.bg, border: `1px solid ${T.border}`,
                color: T.text, fontFamily: T.mono, fontSize: 12,
                outline: "none", marginBottom: 10,
              }}
            />
            <ClaimSendButton
              disabled={!looksLikeBolt11}
              busy={false}
              onSend={() => onResolve(normalizedInvoice)}
            >
              {t("claim.claimViaProviderInvoice", { provider: provider.displayName })}
            </ClaimSendButton>
          </>
        )}

      </div>
    </div>
  );
}

// ── Tando native M-Pesa offramp ────────────────────────────────────────────
//
// Kenya's lead cash-out. The user types their M-Pesa phone number; Chama
// forms the LUD-16 Lightning Address `<msisdn>@bitcoin.co.ke` and resolves it
// to a BOLT11 for the exact claim amount via the SAME path the LN
// DestinationPicker uses (`resolveLightningAddressToInvoice`). The released
// escrow sats pay that invoice and Tando deposits KES to the phone in
// seconds. No redirect, no new fund surface — it rides the existing claim
// journal / double-pay guard because it returns a plain BOLT11 into the
// normal `resolveDestination` path. The address is saved as a payout
// destination (saveAfter: true) so it's one-tap reusable everywhere.
function formatTandoLnurlError(e: unknown): string {
  if (e instanceof LnurlError) {
    switch (e.code) {
      case "LnurlAmountOutOfRangeError":
        return translate(getCurrentLang(), "claim.errTandoAmountRange", { message: e.message });
      case "LnurlDnsError":
        return translate(getCurrentLang(), "claim.errTandoDns");
      case "LnurlServerError":
        return translate(getCurrentLang(), "claim.errTandoServer");
      case "LnurlMalformedError":
        return translate(getCurrentLang(), "claim.errTandoMalformed");
      case "LnurlParseError":
        return translate(getCurrentLang(), "claim.errMpesaAddressInvalid");
    }
  }
  return (e as { message?: string })?.message
    || translate(getCurrentLang(), "claim.errTandoFallback");
}

function TandoMpesaPicker({
  draft,
  payoutSats,
  reserveSats,
  savedDestinations,
  onResolve,
  onBack,
  onCancel,
}: {
  draft?: CardDraft;
  payoutSats: number;
  reserveSats: number;
  savedDestinations: PayoutDestination[];
  /** Fired with the resolved BOLT11 and the Tando Lightning Address used,
   *  so the consumer can save it (saveAfter: true) and dispatch the claim. */
  onResolve: (bolt11: string, address: string) => void;
  onBack: () => void;
  onCancel: () => void;
}) {
  const { t } = useT();
  const btcPrice = useBitcoinPrice();
  const fiatRates = useFiatRates();

  // A saved Tando number is just a saved Lightning Address ending in
  // @bitcoin.co.ke — pull the most-recent one to pre-fill the phone field.
  const lastSavedMsisdn = useMemo(() => {
    const tando = savedDestinations.find((d) => isTandoLightningAddress(d.address));
    return tando ? tandoMsisdnFromAddress(tando.address) : null;
  }, [savedDestinations]);

  const [phone, setPhone] = useCardDraft<string>(draft, "tandoPhone", () =>
    lastSavedMsisdn ? formatKenyanMsisdnDisplay(lastSavedMsisdn) : "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const msisdn = normalizeKenyanMsisdn(phone);
  const valid = msisdn !== null;
  const kesEstimate = formatEstimatedFiatForMsats({
    amountMsats: payoutSats * 1000,
    currency: "KES",
    usdPerBtc: btcPrice.usd,
    usdFiatRates: fiatRates.rates,
  });

  const submit = async () => {
    if (!msisdn) {
      setErr(t("claim.errEnterValidKenyanNumber"));
      return;
    }
    const address = buildTandoLightningAddress(msisdn);
    if (!address) {
      setErr(t("claim.errEnterValidKenyanNumber"));
      return;
    }
    setErr(null);
    setBusy(true);
    try {
      // Pre-resolves .well-known/lnurlp/<msisdn> (validating the address +
      // checking the claim amount against Tando's min/max) then fetches the
      // BOLT11. Throws LnurlAmountOutOfRangeError if out of bounds.
      const bolt11 = await resolveLightningAddressToInvoice(address, payoutSats);
      onResolve(bolt11, address);
      // Parent moves to the running stage and unmounts this picker; leaving
      // busy=true keeps the button disabled in the meantime.
    } catch (e) {
      setErr(formatTandoLnurlError(e));
      setBusy(false);
    }
  };

  return (
    <div
      onClick={onCancel}
      style={{
        position: "fixed", inset: 0, background: "#000c", zIndex: 9998,
        display: "flex", alignItems: "center", justifyContent: "center",
        padding: 16, animation: "fadeIn 0.2s ease",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: T.card, border: `1px solid ${T.borderHi}`,
          borderRadius: T.r, padding: "20px 16px", maxWidth: 420, width: "100%", maxHeight: "92dvh", overflowY: "auto", boxSizing: "border-box",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 16 }}>
          <div>
            <div style={{ fontSize: T.fs.secondary, color: T.muted, fontFamily: T.sans, marginBottom: 4 }}>
              {t("claim.tandoKicker")}
            </div>
            <div style={{ fontSize: 22, fontWeight: 700, color: T.text, fontFamily: T.sans,}}>
              <BitcoinAmount sats={payoutSats} size={22} gap={6} glyphScale={1.2} color={T.text} glyphColor={T.muted} />
            </div>
          </div>
          <CardBack onClick={onBack} disabled={busy} />
        </div>

        <div style={{
          padding: "12px", borderRadius: T.r,
          background: T.greenDim, border: `1px solid ${T.green}44`,
          color: T.text, marginBottom: 12,
        }}>
          <div style={{
            display: "flex", alignItems: "center", justifyContent: "space-between",
            gap: 10, marginBottom: 8,
          }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
              <span style={{ fontSize: 20 }}>🇰🇪</span>
              <span style={{
                color: T.green, fontFamily: T.sans, fontSize: T.fs.secondary,
                fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}>
                {t("claim.cashOutMpesa")}
              </span>
            </div>
            <span style={{
              flexShrink: 0, color: T.green, background: T.greenDim,
              border: `1px solid ${T.green}55`, borderRadius: 4, padding: "2px 6px",
              fontFamily: T.sans, fontSize: T.fs.secondary, fontWeight: 900,
            }}>
              {t("claim.oneTap")}
            </span>
          </div>
          <div style={{
            color: T.muted, fontFamily: T.sans, fontSize: T.fs.secondary,
            lineHeight: 1.5,
          }}>
            {t("claim.tandoBody")}
            {reserveSats > 0 && (
              <>
                {" "}{t("claim.feeReserveBefore")} <BitcoinAmount sats={reserveSats} size={T.fs.secondary} gap={3} glyphScale={1.18} color={T.muted} glyphColor={T.muted} /> {t("claim.feeReserveAfter")}
              </>
            )}
          </div>
        </div>

        <div style={{ fontSize: T.fs.secondary, color: T.muted, fontFamily: T.sans, marginBottom: 6,}}>
          {t("claim.mpesaPhoneLabel")}
        </div>
        <input
          type="tel"
          inputMode="tel"
          autoComplete="off"
          name="chama-mpesa-payout-phone"
          data-bwignore="true"
          data-1p-ignore="true"
          data-lpignore="true"
          data-form-type="other"
          autoCorrect="off"
          spellCheck={false}
          value={phone}
          onChange={(e) => { setPhone(e.target.value); setErr(null); }}
          onKeyDown={(e) => { if (e.key === "Enter" && valid && !busy) { e.preventDefault(); void submit(); } }}
          placeholder="0712 345 678"
          disabled={busy}
          style={{ ...inputStyle, marginBottom: 8 }}
        />

        <div style={{
          fontSize: T.fs.secondary, color: T.muted, fontFamily: T.sans,
          lineHeight: 1.5, marginBottom: 12, minHeight: 14,
        }}>
          {valid ? (
            <>
              {t("claim.payingBefore")} <span style={{ color: T.green }}>{msisdn}@{TANDO_LNADDRESS_DOMAIN}</span>
              {kesEstimate && <> · ≈ {kesEstimate}</>}
            </>
          ) : phone.trim().length > 0 ? (
            t("claim.kenyanNumbersHint")
          ) : (
            kesEstimate ? <>{t("claim.youllReceiveMpesa", { estimate: kesEstimate })}</> : t("claim.safaricomKenya")
          )}
        </div>

        <ClaimSendButton
          disabled={!valid || busy}
          busy={busy}
          onSend={() => void submit()}
        >
          {busy ? t("claim.reachingTando") : t("claim.cashOutMpesa")}
        </ClaimSendButton>

        {err && (
          <div style={{
            marginBottom: 8, padding: 10, borderRadius: T.rs,
            background: T.redDim, border: `1px solid ${T.red}44`,
            color: T.red, fontFamily: T.sans, fontSize: T.fs.secondary, lineHeight: 1.5,
          }}>
            {err}
          </div>
        )}

      </div>
    </div>
  );
}

// ── ChapSmart native M-Pesa offramp (Tanzania) ──────────────────────────────
//
// Tanzania's lead cash-out — the exact Tando mirror. The user types their
// Vodacom M-Pesa number; Chama forms the LUD-16 Lightning Address
// `<msisdn>@chapsmart.com` and resolves it to a BOLT11 for the claim amount via
// the SAME `resolveLightningAddressToInvoice` path. Released escrow sats pay it
// and ChapSmart deposits TZS to the phone in ~60s. No redirect, no new fund
// surface — it returns a plain BOLT11 into the normal `resolveDestination` path
// (same claim journal / double-pay guard), and the address is saved as a payout
// destination (saveAfter: true) so it's one-tap reusable. (Kept a separate
// component from TandoMpesaPicker so the proven Tando path is untouched.)
function formatChapsmartLnurlError(e: unknown): string {
  if (e instanceof LnurlError) {
    switch (e.code) {
      case "LnurlAmountOutOfRangeError":
        return translate(getCurrentLang(), "claim.errChapsmartAmountRange", { message: e.message });
      case "LnurlDnsError":
        return translate(getCurrentLang(), "claim.errChapsmartDns");
      case "LnurlServerError":
        return translate(getCurrentLang(), "claim.errChapsmartServer");
      case "LnurlMalformedError":
        return translate(getCurrentLang(), "claim.errChapsmartMalformed");
      case "LnurlParseError":
        return translate(getCurrentLang(), "claim.errMpesaAddressInvalid");
    }
  }
  return (e as { message?: string })?.message
    || translate(getCurrentLang(), "claim.errChapsmartFallback");
}

function ChapsmartMpesaPicker({
  draft,
  payoutSats,
  reserveSats,
  savedDestinations,
  onResolve,
  onBack,
  onCancel,
}: {
  draft?: CardDraft;
  payoutSats: number;
  reserveSats: number;
  savedDestinations: PayoutDestination[];
  /** Fired with the resolved BOLT11 and the ChapSmart Lightning Address used,
   *  so the consumer can save it (saveAfter: true) and dispatch the claim. */
  onResolve: (bolt11: string, address: string) => void;
  onBack: () => void;
  onCancel: () => void;
}) {
  const { t } = useT();
  const btcPrice = useBitcoinPrice();
  const fiatRates = useFiatRates();

  // A saved ChapSmart number is just a saved Lightning Address ending in
  // @chapsmart.com — pull the most-recent one to pre-fill the phone field.
  const lastSavedMsisdn = useMemo(() => {
    const cs = savedDestinations.find((d) => isChapsmartLightningAddress(d.address));
    return cs ? chapsmartMsisdnFromAddress(cs.address) : null;
  }, [savedDestinations]);

  const [phone, setPhone] = useCardDraft<string>(draft, "chapsmartPhone", () =>
    lastSavedMsisdn ? formatTanzanianMsisdnDisplay(lastSavedMsisdn) : "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const msisdn = normalizeTanzanianMsisdn(phone);
  const valid = msisdn !== null;
  const tzsEstimate = formatEstimatedFiatForMsats({
    amountMsats: payoutSats * 1000,
    currency: "TZS",
    usdPerBtc: btcPrice.usd,
    usdFiatRates: fiatRates.rates,
  });

  const submit = async () => {
    if (!msisdn) {
      setErr(t("claim.errEnterValidTanzanianNumber"));
      return;
    }
    const address = buildChapsmartLightningAddress(msisdn);
    if (!address) {
      setErr(t("claim.errEnterValidTanzanianNumber"));
      return;
    }
    setErr(null);
    setBusy(true);
    try {
      // Pre-resolves .well-known/lnurlp/<msisdn> (validating the address +
      // checking the claim amount against ChapSmart's min/max) then fetches the
      // BOLT11. Throws LnurlAmountOutOfRangeError if out of bounds.
      const bolt11 = await resolveLightningAddressToInvoice(address, payoutSats);
      onResolve(bolt11, address);
    } catch (e) {
      setErr(formatChapsmartLnurlError(e));
      setBusy(false);
    }
  };

  return (
    <div
      onClick={onCancel}
      style={{
        position: "fixed", inset: 0, background: "#000c", zIndex: 9998,
        display: "flex", alignItems: "center", justifyContent: "center",
        padding: 16, animation: "fadeIn 0.2s ease",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: T.card, border: `1px solid ${T.borderHi}`,
          borderRadius: T.r, padding: "20px 16px", maxWidth: 420, width: "100%", maxHeight: "92dvh", overflowY: "auto", boxSizing: "border-box",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 16 }}>
          <div>
            <div style={{ fontSize: T.fs.secondary, color: T.muted, fontFamily: T.sans, marginBottom: 4 }}>
              {t("claim.chapsmartKicker")}
            </div>
            <div style={{ fontSize: 22, fontWeight: 700, color: T.text, fontFamily: T.sans,}}>
              <BitcoinAmount sats={payoutSats} size={22} gap={6} glyphScale={1.2} color={T.text} glyphColor={T.muted} />
            </div>
          </div>
          <CardBack onClick={onBack} disabled={busy} />
        </div>

        <div style={{
          padding: "12px", borderRadius: T.r,
          background: T.greenDim, border: `1px solid ${T.green}44`,
          color: T.text, marginBottom: 12,
        }}>
          <div style={{
            display: "flex", alignItems: "center", justifyContent: "space-between",
            gap: 10, marginBottom: 8,
          }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
              <span style={{ fontSize: 20 }}>🇹🇿</span>
              <span style={{
                color: T.green, fontFamily: T.sans, fontSize: T.fs.secondary,
                fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}>
                {t("claim.cashOutMpesa")}
              </span>
            </div>
            <span style={{
              flexShrink: 0, color: T.green, background: T.greenDim,
              border: `1px solid ${T.green}55`, borderRadius: 4, padding: "2px 6px",
              fontFamily: T.sans, fontSize: T.fs.secondary, fontWeight: 900,
            }}>
              {t("claim.oneTap")}
            </span>
          </div>
          <div style={{
            color: T.muted, fontFamily: T.sans, fontSize: T.fs.secondary,
            lineHeight: 1.5,
          }}>
            {t("claim.chapsmartBody")}
            {reserveSats > 0 && (
              <>
                {" "}{t("claim.feeReserveBefore")} <BitcoinAmount sats={reserveSats} size={T.fs.secondary} gap={3} glyphScale={1.18} color={T.muted} glyphColor={T.muted} /> {t("claim.feeReserveAfter")}
              </>
            )}
          </div>
        </div>

        <div style={{ fontSize: T.fs.secondary, color: T.muted, fontFamily: T.sans, marginBottom: 6,}}>
          {t("claim.mpesaPhoneLabel")}
        </div>
        <input
          type="tel"
          inputMode="tel"
          autoComplete="off"
          name="chama-chapsmart-payout-phone"
          data-bwignore="true"
          data-1p-ignore="true"
          data-lpignore="true"
          data-form-type="other"
          autoCorrect="off"
          spellCheck={false}
          value={phone}
          onChange={(e) => { setPhone(e.target.value); setErr(null); }}
          onKeyDown={(e) => { if (e.key === "Enter" && valid && !busy) { e.preventDefault(); void submit(); } }}
          placeholder="0740 034 110"
          disabled={busy}
          style={{ ...inputStyle, marginBottom: 8 }}
        />

        <div style={{
          fontSize: T.fs.secondary, color: T.muted, fontFamily: T.sans,
          lineHeight: 1.5, marginBottom: 12, minHeight: 14,
        }}>
          {valid ? (
            <>
              {t("claim.payingBefore")} <span style={{ color: T.green }}>{msisdn}@{CHAPSMART_LNADDRESS_DOMAIN}</span>
              {tzsEstimate && <> · ≈ {tzsEstimate}</>}
            </>
          ) : phone.trim().length > 0 ? (
            t("claim.tanzanianNumbersHint")
          ) : (
            tzsEstimate ? <>{t("claim.youllReceiveMpesa", { estimate: tzsEstimate })}</> : t("claim.vodacomTanzania")
          )}
        </div>

        <ClaimSendButton
          disabled={!valid || busy}
          busy={busy}
          onSend={() => void submit()}
        >
          {busy ? t("claim.reachingChapsmart") : t("claim.cashOutMpesa")}
        </ClaimSendButton>

        {err && (
          <div style={{
            marginBottom: 8, padding: 10, borderRadius: T.rs,
            background: T.redDim, border: `1px solid ${T.red}44`,
            color: T.red, fontFamily: T.sans, fontSize: T.fs.secondary, lineHeight: 1.5,
          }}>
            {err}
          </div>
        )}

      </div>
    </div>
  );
}

// ── Strike username → @strike.me cash-out (US / USD) ────────────────────────
//
// For existing Strike users: type only the Strike username (or paste
// `user@strike.me`); Chama completes `<username>@strike.me` and resolves it to
// a BOLT11 via the same `resolveLightningAddressToInvoice` path as any other
// Lightning Address. Released escrow sats pay it. Strike delivers passive
// Lightning to cash only if the user has set Receive currency to Cash — Chama
// can't flip that, so this picker makes them confirm it before sending. No
// redirect, no new fund surface; the address is saved as a payout destination.
function formatStrikeLnurlError(e: unknown): string {
  if (e instanceof LnurlError) {
    switch (e.code) {
      case "LnurlAmountOutOfRangeError":
        return translate(getCurrentLang(), "claim.errStrikeAmountRange", { message: e.message });
      case "LnurlDnsError":
        return translate(getCurrentLang(), "claim.errStrikeDns");
      case "LnurlServerError":
        return translate(getCurrentLang(), "claim.errStrikeServer");
      case "LnurlMalformedError":
        return translate(getCurrentLang(), "claim.errStrikeMalformed");
      case "LnurlParseError":
        return translate(getCurrentLang(), "claim.errStrikeParse");
    }
  }
  return (e as { message?: string })?.message
    || translate(getCurrentLang(), "claim.errStrikeFallback");
}

function StrikeUsdPicker({
  draft,
  payoutSats,
  reserveSats,
  savedDestinations,
  initialAddress,
  onResolve,
  onBack,
  onCancel,
}: {
  draft?: CardDraft;
  payoutSats: number;
  reserveSats: number;
  savedDestinations: PayoutDestination[];
  initialAddress?: string | null;
  /** Fired with the resolved BOLT11 and the Strike Lightning Address used,
   *  so the consumer can save it (saveAfter: true) and dispatch the claim. */
  onResolve: (bolt11: string, address: string) => void;
  onBack: () => void;
  onCancel: () => void;
}) {
  const { t } = useT();
  const btcPrice = useBitcoinPrice();
  const fiatRates = useFiatRates();

  // A saved Strike destination is just a saved Lightning Address ending in
  // @strike.me — pull the most-recent one to pre-fill the username field.
  const lastSavedUsername = useMemo(() => {
    const strike = savedDestinations.find((d) => isStrikeLightningAddress(d.address));
    return strike ? strikeUsernameFromAddress(strike.address) : null;
  }, [savedDestinations]);

  const initialUsername = useMemo(() => {
    const selected = initialAddress ? strikeUsernameFromAddress(initialAddress) : null;
    return selected ?? lastSavedUsername ?? "";
  }, [initialAddress, lastSavedUsername]);

  const [username, setUsername] = useCardDraft<string>(draft, "strikeUsername", () => initialUsername);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [cashReady, setCashReady] = useCardDraft<boolean>(draft, "strikeCashReady", false);

  const completedAddress = buildStrikeLightningAddress(username);
  const valid = completedAddress !== null;
  const readyToSend = valid && cashReady && !busy;
  const usdEstimate = formatEstimatedFiatForMsats({
    amountMsats: payoutSats * 1000,
    currency: "USD",
    usdPerBtc: btcPrice.usd,
    usdFiatRates: fiatRates.rates,
  });

  const submit = async () => {
    const address = buildStrikeLightningAddress(username);
    if (!address) {
      setErr(t("claim.errEnterStrikeUsername"));
      return;
    }
    if (!cashReady) {
      setErr(t("claim.errConfirmCashReceive"));
      return;
    }
    setErr(null);
    setBusy(true);
    try {
      // Pre-resolves .well-known/lnurlp/<username> (validating the address +
      // checking the claim amount against Strike's min/max) then fetches the
      // BOLT11. Throws LnurlAmountOutOfRangeError if out of bounds.
      const bolt11 = await resolveLightningAddressToInvoice(address, payoutSats);
      onResolve(bolt11, address);
    } catch (e) {
      setErr(formatStrikeLnurlError(e));
      setBusy(false);
    }
  };

  return (
    <div
      onClick={onCancel}
      style={{
        position: "fixed", inset: 0, background: "#000c", zIndex: 9998,
        display: "flex", alignItems: "center", justifyContent: "center",
        padding: 16, animation: "fadeIn 0.2s ease",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: T.card, border: `1px solid ${T.borderHi}`,
          borderRadius: T.r, padding: "20px 16px", maxWidth: 420, width: "100%", maxHeight: "92dvh", overflowY: "auto", boxSizing: "border-box",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 16 }}>
          <div>
            <div style={{ fontSize: T.fs.secondary, color: T.muted, fontFamily: T.sans, marginBottom: 4 }}>
              {t("claim.strikeKicker")}
            </div>
            <div style={{ fontSize: 22, fontWeight: 700, color: T.text, fontFamily: T.sans,}}>
              <BitcoinAmount sats={payoutSats} size={22} gap={6} glyphScale={1.2} color={T.text} glyphColor={T.muted} />
            </div>
          </div>
          <CardBack onClick={onBack} disabled={busy} />
        </div>

        <div style={{
          padding: "12px", borderRadius: T.r,
          background: T.greenDim, border: `1px solid ${T.green}44`,
          color: T.text, marginBottom: 12,
        }}>
          <div style={{
            display: "flex", alignItems: "center", justifyContent: "space-between",
            gap: 10, marginBottom: 8,
          }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
              <span style={{ fontSize: 20 }}>🇺🇸</span>
              <span style={{
                color: T.green, fontFamily: T.sans, fontSize: T.fs.secondary,
                fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}>
                {t("claim.strikeTitle")}
              </span>
            </div>
            <span style={{
              flexShrink: 0, color: T.green, background: T.greenDim,
              border: `1px solid ${T.green}55`, borderRadius: 4, padding: "2px 6px",
              fontFamily: T.sans, fontSize: T.fs.secondary, fontWeight: 900,
            }}>
              {t("claim.badgeNative")}
            </span>
          </div>
          <div style={{
            color: T.muted, fontFamily: T.sans, fontSize: T.fs.secondary,
            lineHeight: 1.5,
          }}>
            {t("claim.strikeBodyBefore")}{" "}
            <span style={{ color: T.green }}>@{STRIKE_LNADDRESS_DOMAIN}</span>{t("claim.strikeBodyAfter")}
            {reserveSats > 0 && (
              <>
                {" "}{t("claim.feeReserveBefore")} <BitcoinAmount sats={reserveSats} size={T.fs.secondary} gap={3} glyphScale={1.18} color={T.muted} glyphColor={T.muted} /> {t("claim.feeReserveAfter")}
              </>
            )}
          </div>
        </div>

        <div style={{
          padding: "10px 12px", borderRadius: T.r, marginBottom: 12,
          background: T.amberDim, border: `1px solid ${T.amber}44`,
        }}>
          <div style={{
            color: T.amber, fontFamily: T.sans, fontSize: T.fs.secondary,
            fontWeight: 700, lineHeight: 1.4, marginBottom: 6,
          }}>
            {t("claim.strikeCashTitle")}
          </div>
          <div style={{
            color: T.muted, fontFamily: T.sans, fontSize: T.fs.secondary,
            lineHeight: 1.5, marginBottom: 8,
          }}>
            {STRIKE_CASH_HINT}
          </div>
          <ol style={{
            margin: "0 0 8px", paddingLeft: 18, color: T.muted,
            fontFamily: T.sans, fontSize: T.fs.secondary, lineHeight: 1.55,
          }}>
            {STRIKE_CASH_STEPS.map((step) => (
              <li key={step} style={{ marginBottom: 2 }}>{step}</li>
            ))}
          </ol>
          <div style={{
            color: T.muted, fontFamily: T.sans, fontSize: T.fs.secondary, lineHeight: 1.45,
          }}>
            {STRIKE_CASH_CAVEAT} {t("claim.strikeSendsSats")}
          </div>
        </div>

        <div style={{ fontSize: T.fs.secondary, color: T.muted, fontFamily: T.sans, marginBottom: 6,}}>
          {t("claim.strikeUsernameLabel")}
        </div>
        <div style={{ position: "relative", marginBottom: 8 }}>
          <input
            type="text"
            inputMode="text"
            autoComplete="username"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            value={username}
            onChange={(e) => {
              const raw = e.target.value;
              // Paste of alice@strike.me / https://strike.me/alice → collapse
              // to bare username so the @strike.me suffix doesn't double up.
              const n = buildStrikeLightningAddress(raw)
                ? normalizeStrikeUsername(raw)
                : null;
              setUsername(
                n && (raw.includes("@") || /strike\.me/i.test(raw)) ? n : raw,
              );
              setErr(null);
            }}
            onKeyDown={(e) => { if (e.key === "Enter" && valid && !busy) { e.preventDefault(); void submit(); } }}
            placeholder="alice"
            disabled={busy}
            style={{
              ...inputStyle,
              marginBottom: 0,
              paddingRight: 110,
            }}
          />
          <span style={{
            position: "absolute", right: 12, top: "50%", transform: "translateY(-50%)",
            color: valid ? T.green : T.muted, fontFamily: T.sans, fontSize: T.fs.secondary,
            fontWeight: 700, pointerEvents: "none",
          }}>
            @{STRIKE_LNADDRESS_DOMAIN}
          </span>
        </div>

        <div style={{
          fontSize: 10, color: T.muted, fontFamily: T.mono,
          lineHeight: 1.5, marginBottom: 12, minHeight: 14,
        }}>
          {valid && completedAddress ? (
            <>
              {t("claim.payingBefore")} <span style={{ color: T.green }}>{completedAddress}</span>
              {usdEstimate && <> · ≈ {usdEstimate} {t("claim.ifCashReceiveOn")}</>}
            </>
          ) : username.trim().length > 0 ? (
            t("claim.strikeHandleHint")
          ) : (
            usdEstimate
              ? <>{t("claim.strikeEstimate", { estimate: usdEstimate })}</>
              : t("claim.strikeUsernameOnly")
          )}
        </div>

        <label style={{
          display: "flex", alignItems: "flex-start", gap: 10,
          padding: "10px 12px", borderRadius: T.rs,
          background: cashReady ? T.greenDim : T.surface,
          border: `1px solid ${cashReady ? `${T.green}66` : T.border}`,
          color: cashReady ? T.text : T.muted,
          fontFamily: T.sans, fontSize: T.fs.secondary, lineHeight: 1.45,
          marginBottom: 12, cursor: busy ? "not-allowed" : "pointer",
        }}>
          <input
            type="checkbox"
            checked={cashReady}
            disabled={busy}
            onChange={(e) => {
              setCashReady(e.target.checked);
              setErr(null);
            }}
            style={{ marginTop: 1, accentColor: T.green }}
          />
          <span>
            {t("claim.strikeCashCheckbox")}
          </span>
        </label>

        <ClaimSendButton
          disabled={!readyToSend}
          busy={busy}
          onSend={() => void submit()}
        >
          {busy ? t("claim.reachingStrike") : cashReady ? t("claim.sendToStrike") : t("claim.confirmCashReceive")}
        </ClaimSendButton>

        {err && (
          <div style={{
            marginBottom: 8, padding: 10, borderRadius: T.rs,
            background: T.redDim, border: `1px solid ${T.red}44`,
            color: T.red, fontFamily: T.sans, fontSize: T.fs.secondary, lineHeight: 1.5,
          }}>
            {err}
          </div>
        )}

      </div>
    </div>
  );
}

export function OnchainPayoutPicker({
  federationName, pegOutFeeSats,
  draft,
  payoutSats,
  onResolve,
  onBack,
  onCancel,
}: {
  federationName?: string;
  pegOutFeeSats?: number;
  draft?: CardDraft;
  payoutSats: number;
  onResolve: (address: string) => void;
  onBack: () => void;
  onCancel: () => void;
}) {
  const { t } = useT();
  const [address, setAddress] = useCardDraft<string>(draft, "onchainAddress", "");
  const trimmed = address.trim();
  const looksLikeBitcoinAddress = /^(bc1|[13])[a-zA-HJ-NP-Z0-9]{20,}$/i.test(trimmed);

  return (
    <div
      onClick={onCancel}
      style={{
        position: "fixed", inset: 0, background: "#000c", zIndex: 9998,
        display: "flex", alignItems: "center", justifyContent: "center",
        padding: 16, animation: "fadeIn 0.2s ease",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: T.card, border: `1px solid ${T.borderHi}`,
          borderRadius: T.r, padding: "20px 16px", maxWidth: 420, width: "100%", maxHeight: "92dvh", overflowY: "auto", boxSizing: "border-box",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 16 }}>
          <div>
            <div style={{ fontSize: T.fs.secondary, color: T.muted, fontFamily: T.sans, marginBottom: 4 }}>
              {t("claim.onchainClaimKicker")}
            </div>
            <div style={{ fontSize: 22, fontWeight: 700, color: T.text, fontFamily: T.sans,}}>
              <BitcoinAmount sats={payoutSats} size={22} gap={6} glyphScale={1.2} color={T.text} glyphColor={T.muted} />
            </div>
          </div>
          <CardBack onClick={onBack} />
        </div>
        <div style={{
          padding: "10px 12px", borderRadius: T.rs,
          background: T.amberDim, border: `1px solid ${T.amber}44`,
          color: T.amber, fontFamily: T.sans, fontSize: T.fs.secondary,
          lineHeight: 1.5, marginBottom: 12,
        }}>
          <div>{t("payment.federationWithdrawal", {federation:federationName || t("claim.yourFederation")})}</div>
          <div>{pegOutFeeSats !== undefined ? t("payment.pegOutFee", {fee:pegOutFeeSats}) : t("payment.pegOutFeeUnavailable")}</div>
          {t("claim.onchainSlowPath")}
        </div>
        <textarea
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          placeholder="bc1..."
          rows={3}
          style={{
            width: "100%", boxSizing: "border-box", resize: "vertical",
            minHeight: 74, padding: "10px 12px", borderRadius: T.rs,
            background: T.bg, border: `1px solid ${T.border}`,
            color: T.text, fontFamily: T.mono, fontSize: 12,
            outline: "none", marginBottom: 10,
          }}
        />
        <ClaimSendButton
          disabled={!looksLikeBitcoinAddress}
          busy={false}
          onSend={() => onResolve(trimmed)}
        >
          {looksLikeBitcoinAddress ? t("claim.sendTo", { amount: payoutSats.toLocaleString(), destination: `${trimmed.slice(0, 10)}…${trimmed.slice(-6)}` }) : t("claim.pasteBitcoin")}
        </ClaimSendButton>
      </div>
    </div>
  );
}

// v1.2.4: the inline ChapsmartPayoutOption (phone + name form that
// POSTed to the now-dead nwc.chapsmart.com endpoint) was deleted. ChapSmart
// then GRADUATED (like Tando) to a native LUD-16 M-Pesa offramp — the
// ChapsmartMpesaPicker above (`<phone>@chapsmart.com`), NOT a redirect and no
// longer in external-swap-registry.ts. The per-user profile helpers (phone +
// name) remain in chapsmart-payout.ts, unused by this native path (which
// pre-fills from saved Lightning-Address destinations like Tando).

// ── Sub-panels ──────────────────────────────────────────────────────────

function RunningPanel({
  phase,
  payoutMethod,
  onEscape,
}: {
  phase: ClaimAndPayoutPhase;
  payoutMethod: PayoutMethod | null;
  onEscape?: () => void;
}) {
  const { t } = useT();
  // v3.5.1 claim-hang: reveal an escape if the in-progress stage runs long.
  // A healthy claim+payout resolves well under this; a stall (cross-fed or
  // unreachable federation) would otherwise trap the user on a spinner with
  // no exit (the close button + click-outside are terminal-only).
  const [showEscape, setShowEscape] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setShowEscape(true), 25_000);
    return () => clearTimeout(t);
  }, []);

  const message =
    phase.kind === "claiming" ? t("claim.phaseClaiming") :
    phase.kind === "confirming" && payoutMethod?.kind === "ecash"
      ? t("claim.phaseConfirmingEcash")
      : phase.kind === "confirming" ? t("claim.phaseConfirming") :
    phase.kind === "exporting-ecash" ? t("claim.phaseExportingEcash") :
    phase.kind === "paying-onchain" ? t("claim.phasePayingOnchain") :
    phase.kind === "payout-confirming" ? t("claim.phasePayoutConfirming") :
    phase.kind === "paying-invoice" && payoutMethod?.kind === "tando"
      ? t("claim.phaseSendingMpesaTando")
      : phase.kind === "paying-invoice" && payoutMethod?.kind === "chapsmart"
      ? t("claim.phaseSendingMpesaChapsmart")
      : phase.kind === "paying-invoice" && payoutMethod?.kind === "strike"
      ? t("claim.phaseSendingStrike")
      : phase.kind === "paying-invoice" && payoutMethod?.kind === "external"
      ? t("claim.phaseSendingProvider", { provider: payoutMethod.match.provider.displayName })
      : phase.kind === "paying-invoice" ? t("claim.phaseSendingWallet") :
    t("claim.phaseWorking");
  const tone =
    phase.kind === "paying-onchain" ? T.amber :
    phase.kind === "paying-invoice" ? T.amber :
    phase.kind === "confirming" ? T.amber :
    phase.kind === "payout-confirming" ? T.amber :
    T.purple;
  const toneDim =
    phase.kind === "paying-onchain" ? T.amberDim :
    phase.kind === "paying-invoice" ? T.amberDim :
    phase.kind === "confirming" ? T.amberDim :
    phase.kind === "payout-confirming" ? T.amberDim :
    T.purpleDim;

  return (
    <div style={{
      padding: "32px 16px", textAlign: "center",
      background: toneDim, border: `1px solid ${tone}44`, borderRadius: T.r,
    }}>
      <div style={{
        width: 10, height: 10, borderRadius: "50%",
        background: tone, animation: "pulse 1.4s ease-in-out infinite",
        margin: "0 auto 12px",
      }} />
      <div style={{ fontSize: T.fs.secondary, fontWeight: 600, color: tone, fontFamily: T.sans,}}>
        {message}
      </div>
      {showEscape && onEscape && (
        <div style={{ marginTop: 18 }}>
          <div style={{ fontSize: T.fs.secondary, color: T.muted, fontFamily: T.sans, marginBottom: 8, lineHeight: 1.5 }}>
            {t("claim.longRunningEscape")}
          </div>
          <button
            onClick={onEscape}
            style={{
              width: "100%", padding: "10px 16px", borderRadius: T.rs,
              background: T.surface, border: `1px solid ${T.border}`,
              color: T.text, fontFamily: T.sans, fontSize: T.fs.secondary, fontWeight: 700,
              cursor: "pointer",
            }}
          >
            {t("claim.closeCheckLater")}
          </button>
        </div>
      )}
    </div>
  );
}

function TerminalPanel({
  terminal, payoutMethod, retryProbing, recoveryCtaWorthwhile,
  onRetry, onClose,
}: {
  terminal: ClaimAndPayoutTerminal;
  payoutMethod: PayoutMethod | null;
  retryProbing: boolean;
  /** v2.1.1: whether Me's Recover surface will actually show this amount
   *  (it stays quiet below the material line). Gates the "Show recovery
   *  now" CTA so sub-material payout failures aren't pointed at a
   *  surface that will ignore them. */
  recoveryCtaWorthwhile: boolean;
  onRetry: () => void;
  onClose: () => void;
}) {
  const { t } = useT();
  if (terminal.kind === "ecash-ready") return null;
  if (terminal.kind === "done") {
    return (
      <div style={{
        padding: "32px 16px", textAlign: "center",
        background: T.greenDim, border: `1px solid ${T.green}66`,
        borderRadius: T.r, animation: "fadeIn 0.3s ease",
      }}>
        <div style={{ fontSize: 48, marginBottom: 12 }}>✓</div>
        <div style={{ fontSize: 14, fontWeight: 700, color: T.green, fontFamily: T.sans, marginBottom: 6 }}>
          {payoutMethod?.kind === "tando" || payoutMethod?.kind === "chapsmart"
            ? t("claim.sentToMpesa")
            : payoutMethod?.kind === "strike"
              ? t("claim.sentToStrike")
            : payoutMethod?.kind === "external"
              ? t("claim.sentToProvider", { provider: payoutMethod.match.provider.displayName })
              : t("claim.sentToWallet")}
        </div>
        <div style={{ fontSize: T.fs.secondary, color: T.muted, fontFamily: T.sans, marginTop: 12 }}>
          {t("claim.closing")}
        </div>
      </div>
    );
  }

  // Error states share a common card layout but vary in tone + message
  // + retry affordance.
  let title: string;
  let subtitle: string;
  let tone: string;
  let toneDim: string;
  let icon: string;
  let showRetry = false;
  // A payout failure leaves the trade un-COMPLETEd on purpose — the
  // Claim button is still alive and retries with a fresh invoice. That's
  // a better retry path than the recovery surface, especially for
  // sub-material amounts that the banner keeps quiet.
  const claimStillOpen =
    terminal.kind === "payout-failed" && terminal.claimCompleted === false;
  const showRecoveryCta =
    terminal.kind === "payout-failed" && !claimStillOpen && recoveryCtaWorthwhile;

  // v1.2.5: translate NWC / BOLT error codes into human copy here too
  // (in addition to the App-level toast wrapper) so the in-modal
  // terminal panel reads cleanly even on the brief beat before the
  // modal closes and the toast takes over.
  const cryptoUnavailable = missingWebCrypto(terminal.error);
  const humanizedError = cryptoUnavailable ? t("claim.browserNeedsHttps") : humanizeNwcError(terminal.error);

  if (terminal.kind === "claim-failed") {
    const settlementFailed = /reissue|consumed|settle/i.test(terminal.error);
    // An INCOMPLETE CHAIN is not a settlement failure: no notes were touched,
    // nothing moved, and the sats are still the winner's. It means this device
    // cannot see the LOCK body (relays evicted it, or this client never held
    // it). That is recoverable — by retrying after a cache repair, or by the
    // counterparty opening the trade so their copy republishes — so it reads
    // amber and offers Try again instead of a red dead end (Jet, 2026-09-20).
    const incompleteChain = /not fully loaded|may be incomplete|no lock data|no shares available/i
      .test(terminal.error);
    if (cryptoUnavailable) {
      title = t("claim.browserCannotClaim");
      subtitle = humanizedError;
      tone = T.amber; toneDim = T.amberDim; icon = "!";
    } else if (incompleteChain) {
      title = t("claim.titleTradeNotSynced");
      subtitle = t("claim.bodyTradeNotSynced") + (terminal.error.match(/ \([A-Z_]+(?: · [^)]*)?\)$/)?.[0] ?? "");
      tone = T.amber;
      toneDim = T.amberDim;
      icon = "↻";
      showRetry = true;
    } else {
      title = settlementFailed ? t("claim.titleClaimDidNotSettle") : t("claim.titleCouldntRecoverShare");
      subtitle = humanizedError;
      tone = T.red;
      toneDim = T.redDim;
      icon = "✕";
    }
  } else if (terminal.kind === "claim-bridge-threw") {
    // v0.3.1 Phase 1: retry-able structural failure (FED_PROBE_FAILED
    // / FED_MISMATCH). Surface the actual underlying error and offer
    // Try again. No sats moved — safe to retry.
    title = t("claim.titleCouldntReachChama");
    subtitle = humanizedError;
    tone = T.amber;
    toneDim = T.amberDim;
    icon = "⚠";
    showRetry = true;
  } else if (terminal.kind === "claim-pending") {
    title = t("claim.titleSatsStillArriving");
    subtitle = humanizedError;
    tone = T.amber;
    toneDim = T.amberDim;
    icon = "⏳";
    showRetry = true;
  } else if (terminal.kind === "payout-confirming") {
    // 3.5.1 — the payout is SUBMITTED but unconfirmed. Deliberately NO retry
    // affordance: re-paying is the double-send this guards against. Chama
    // re-attaches to the payment in the background; the user just waits.
    title = t("claim.titlePayoutSentConfirming");
    subtitle = terminal.error
      ?? t("claim.payoutConfirmingBody");
    tone = T.amber;
    toneDim = T.amberDim;
    icon = "⏳";
  } else {
    // payout-failed
    title = t("claim.titlePayoutCouldntBeSent");
    subtitle = claimStillOpen
      ? t("claim.payoutFailedRetryClaim", { error: humanizedError })
      : showRecoveryCta
        ? t("claim.payoutFailedShowRecovery", { error: humanizedError })
        : t("claim.payoutFailedPlain", { error: humanizedError });
    tone = T.amber;
    toneDim = T.amberDim;
    icon = "⏳";
  }

  return (
    <div>
      <div style={{
        padding: "20px 16px", textAlign: "center",
        background: toneDim, border: `1px solid ${tone}66`, borderRadius: T.r,
        marginBottom: 12,
      }}>
        <div style={{ fontSize: 28, marginBottom: 8 }}>{icon}</div>
        <div style={{ fontSize: 12, fontWeight: 700, color: tone, fontFamily: T.sans, marginBottom: 4 }}>
          {title}
        </div>
        <div style={{
          fontSize: T.fs.secondary, color: T.muted, fontFamily: T.sans,
          whiteSpace: "pre-wrap", wordBreak: "break-word",
        }}>
          {subtitle}
        </div>
      </div>
      {showRetry && (
        <button
          disabled={retryProbing}
          onClick={onRetry}
          style={{
            width: "100%", padding: "12px 16px", borderRadius: T.rs,
            background: T.surface,
            border: `1px solid ${T.accent}`,
            color: retryProbing ? T.muted : T.accent,
            fontFamily: T.sans, fontSize: T.fs.secondary, fontWeight: 700,
            cursor: retryProbing ? "not-allowed" : "pointer",
            marginBottom: 8,
            display: "flex", alignItems: "center", justifyContent: "center", gap: 8,
          }}
        >
          {retryProbing && (
            <span style={{
              width: 8, height: 8, borderRadius: "50%",
              background: T.muted, animation: "pulse 1.4s ease-in-out infinite",
            }} />
          )}
          {retryProbing ? t("claim.checkingChama") : t("claim.tryAgain")}
        </button>
      )}
      <button
        onClick={onClose}
        disabled={retryProbing}
        style={{
          width: "100%", padding: "10px 16px", borderRadius: T.rs,
          background: showRecoveryCta ? T.amber : T.surface,
          border: `1px solid ${showRecoveryCta ? T.amber : T.border}`,
          color: showRecoveryCta ? T.onInk : T.muted,
          fontFamily: T.sans, fontSize: T.fs.secondary, fontWeight: 700,
          cursor: retryProbing ? "not-allowed" : "pointer",
          boxShadow: showRecoveryCta ? `0 0 24px ${T.amber}33` : "none",
        }}
      >
        {showRecoveryCta ? t("claim.showRecoveryNow") : t("common.close")}
      </button>
    </div>
  );
}

/** v7 redesign: the final "send my payout here" button of every claim route.
 *  While CLAIM_HOLD_IN_SHEET is off (today) it is a plain tap — the hold sits
 *  on the trade room's Collect — restyled as the ink money button. Turned on
 *  (Jet's option b), the same handler fires from a hold instead. Behaviour is
 *  otherwise identical in both modes: same handler, same disabled guard. */
function ClaimSendButton({ onSend, disabled, busy, children }: {
  onSend: () => void; disabled: boolean; busy: boolean; children: React.ReactNode;
}) {
  const { t } = useT();
  if (CLAIM_HOLD_IN_SHEET) {
    return <HoldToConfirm label={children} onConfirm={onSend} disabled={disabled} busy={busy}
      hint={t("common.holdToConfirm")} armedLabel={t("common.holdArmed")} />;
  }
  return (
    <button type="button" onClick={onSend} disabled={disabled}
      style={buttonStyle("primary", { money: true, disabled })}>
      {children}
    </button>
  );
}

/** The short send label keeps its destination visible beside the action. */
export function ClaimHoldDestination({ destination }: { destination: string }) {
  const { t } = useT();
  return <div style={{ fontSize: T.fs.body, fontFamily: T.sans, color: T.ink, lineHeight: 1.45, overflowWrap: "anywhere", marginTop: 8 }}>
    {t("claim.toDestination", { destination })}
  </div>;
}
