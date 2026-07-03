/**
 * Agent metric instruments.
 *
 * Label model (PLAN.md §2 / §4):
 *   - LOCAL metrics describe this host -> include a `host` label.
 *   - GLOBAL metrics describe chain-wide state -> MUST NOT include `host`
 *     (otherwise two agents would emit identical-but-host-differing series).
 *
 * The run mode decides which instrument set is registered: `node` registers
 * only local instruments, `global` only global, `all` both. A `global`-mode
 * agent therefore has no local instruments at all — it is structurally
 * incapable of emitting a `host`-labelled series.
 *
 * {@link localAttributes} / {@link globalAttributes} are the single source of
 * truth for the host-label rule and are unit tested.
 */

import type { Attributes, Meter } from "@opentelemetry/api";
import { PACKAGE_NAME } from "../../core/config/index.js";
import {
  modeHasGlobalScrapers,
  modeHasLocalScrapers,
  type AgentConfig,
} from "../config.js";
import { LIFECYCLE_STATE_VALUES } from "../lifecycle.js";
import { getAgentState, type LocalAttesterRuntimeState } from "../state.js";

/** Build attributes for a LOCAL metric — always carries `network` + `host`. */
export const localAttributes = (
  network: string,
  host: string,
  extra: Record<string, string> = {},
): Attributes => ({ network, host, ...extra });

/** Build attributes for a GLOBAL metric — carries `network`, never `host`. */
export const globalAttributes = (
  network: string,
  extra: Record<string, string> = {},
): Attributes => {
  // Defensive: a `host` key must never reach a global series.
  if ("host" in extra) {
    throw new Error("Global metrics must not carry a `host` attribute.");
  }
  return { network, ...extra };
};

/**
 * Pick the local attester that will activate SOONEST without a coinbase
 * configured — the headline ops signal. Considers only attesters that are in
 * the entry queue (have an ETA) and lack a coinbase. Returns `undefined` when
 * there is none (the healthy case).
 *
 * Pure function — unit tested.
 */
export const selectNextMissingCoinbase = (
  keys: Iterable<LocalAttesterRuntimeState>,
): LocalAttesterRuntimeState | undefined => {
  let soonest: LocalAttesterRuntimeState | undefined;
  for (const key of keys) {
    if (key.coinbase) continue; // has a coinbase — fine
    if (key.entryQueueEtaTimestamp === undefined) continue; // not in the entry queue
    if (
      soonest?.entryQueueEtaTimestamp === undefined ||
      key.entryQueueEtaTimestamp < soonest.entryQueueEtaTimestamp
    ) {
      soonest = key;
    }
  }
  return soonest;
};

const metricName = (suffix: string): string => `${PACKAGE_NAME}_${suffix}`;

/**
 * Register agent observable gauges against `meter`, selected by run mode.
 * Callbacks read live agent state at export time.
 */
export const registerAgentMetrics = (meter: Meter, config: AgentConfig): void => {
  if (modeHasLocalScrapers(config.mode)) {
    registerLocalMetrics(meter);
  }
  if (modeHasGlobalScrapers(config.mode)) {
    registerGlobalMetrics(meter, config);
  }
};

/** Register the per-host (`host`-labelled) local metrics. */
const registerLocalMetrics = (meter: Meter): void => {
  // ── local: attester presence ────────────────────────────────────────────
  const attesterPresent = meter.createObservableGauge(metricName("attester_present"), {
    description: "1 for each attester whose registered-key file is present on this host",
  });
  attesterPresent.addCallback((result) => {
    const { local } = getAgentState();
    for (const key of local.keys.values()) {
      result.observe(
        1,
        localAttributes(local.network, local.host, {
          registry: key.registry,
          attester_address: key.attesterAddress,
        }),
      );
    }
  });

  // ── local: coinbase configured ──────────────────────────────────────────
  const coinbaseConfigured = meter.createObservableGauge(
    metricName("attester_coinbase_configured"),
    { description: "1 when the local attester has a coinbase configured, 0 otherwise" },
  );
  coinbaseConfigured.addCallback((result) => {
    const { local } = getAgentState();
    for (const key of local.keys.values()) {
      result.observe(
        key.coinbase ? 1 : 0,
        localAttributes(local.network, local.host, {
          registry: key.registry,
          attester_address: key.attesterAddress,
        }),
      );
    }
  });

  // ── local: lifecycle state ──────────────────────────────────────────────
  // Value-as-state (see LIFECYCLE_STATE_VALUES in lifecycle.ts): emitting the
  // state as a label would let the OTel SDK's cumulative aggregator retain
  // every (attester, state) it ever saw, producing ghost series after every
  // transition.
  const lifecycleState = meter.createObservableGauge(
    metricName("attester_lifecycle_state"),
    {
      description:
        "Numeric lifecycle state of the local attester — 0=NEW, 1=IN_STAKING_PROVIDER_QUEUE, 2=ROLLUP_ENTRY_QUEUE, 3=ACTIVE, 4=NO_LONGER_ACTIVE",
    },
  );
  lifecycleState.addCallback((result) => {
    const { local } = getAgentState();
    for (const key of local.keys.values()) {
      result.observe(
        LIFECYCLE_STATE_VALUES[key.lifecycleState],
        localAttributes(local.network, local.host, {
          registry: key.registry,
          attester_address: key.attesterAddress,
        }),
      );
    }
  });

  // ── local: provider queue membership ────────────────────────────────────
  const providerQueueMembership = meter.createObservableGauge(
    metricName("attester_provider_queue_membership"),
    { description: "1 when the local attester is in its registry's staking-provider queue" },
  );
  providerQueueMembership.addCallback((result) => {
    const { local } = getAgentState();
    for (const key of local.keys.values()) {
      result.observe(
        key.inProviderQueue ? 1 : 0,
        localAttributes(local.network, local.host, {
          registry: key.registry,
          attester_address: key.attesterAddress,
        }),
      );
    }
  });

  // ── local: entry queue position ─────────────────────────────────────────
  const entryQueuePosition = meter.createObservableGauge(
    metricName("attester_entry_queue_position"),
    { description: "Index of the local attester in the global rollup entry queue (0 = next)" },
  );
  entryQueuePosition.addCallback((result) => {
    const { local } = getAgentState();
    for (const key of local.keys.values()) {
      if (key.entryQueuePosition !== undefined) {
        result.observe(
          key.entryQueuePosition,
          localAttributes(local.network, local.host, {
            registry: key.registry,
            attester_address: key.attesterAddress,
          }),
        );
      }
    }
  });

  // ── local: entry queue ETA ──────────────────────────────────────────────
  const entryQueueEta = meter.createObservableGauge(
    metricName("attester_entry_queue_eta_timestamp"),
    {
      description: "Estimated unix timestamp the local attester activates from the entry queue",
      unit: "s",
    },
  );
  entryQueueEta.addCallback((result) => {
    const { local } = getAgentState();
    for (const key of local.keys.values()) {
      if (key.entryQueueEtaTimestamp !== undefined) {
        result.observe(
          key.entryQueueEtaTimestamp,
          localAttributes(local.network, local.host, {
            registry: key.registry,
            attester_address: key.attesterAddress,
          }),
        );
      }
    }
  });

  // ── local: next missing-coinbase ETA (convenience — soonest only) ───────
  const nextMissingCoinbase = meter.createObservableGauge(
    metricName("next_missing_coinbase_eta_timestamp"),
    {
      description:
        "Estimated unix timestamp the SOONEST local attester WITHOUT a coinbase activates",
      unit: "s",
    },
  );
  nextMissingCoinbase.addCallback((result) => {
    const { local } = getAgentState();
    const soonest = selectNextMissingCoinbase(local.keys.values());
    if (soonest?.entryQueueEtaTimestamp !== undefined) {
      result.observe(
        soonest.entryQueueEtaTimestamp,
        localAttributes(local.network, local.host, {
          attester_address: soonest.attesterAddress,
        }),
      );
    }
  });

  // ── local: publisher balances ───────────────────────────────────────────
  const publisherBalance = meter.createObservableGauge(metricName("publisher_balance_wei"), {
    description: "L1 ETH balance of a local publisher address, in wei",
    unit: "wei",
  });
  publisherBalance.addCallback((result) => {
    const { local } = getAgentState();
    for (const pub of local.publishers.values()) {
      result.observe(
        Number(pub.balanceWei),
        localAttributes(local.network, local.host, { publisher_address: pub.publisherAddress }),
      );
    }
  });

  const publisherTopUp = meter.createObservableGauge(
    metricName("publisher_required_topup_wei"),
    { description: "ETH top-up required to fund a local publisher, in wei (0 when funded)", unit: "wei" },
  );
  publisherTopUp.addCallback((result) => {
    const { local } = getAgentState();
    for (const pub of local.publishers.values()) {
      result.observe(
        Number(pub.requiredTopUpWei),
        localAttributes(local.network, local.host, { publisher_address: pub.publisherAddress }),
      );
    }
  });

  // ── local: scrape freshness ─────────────────────────────────────────────
  const localScraped = meter.createObservableGauge(
    metricName("local_last_scraped_timestamp"),
    { description: "Unix timestamp of the last successful local scrape", unit: "s" },
  );
  localScraped.addCallback((result) => {
    const { local } = getAgentState();
    for (const [scraper, ts] of local.lastScraped) {
      result.observe(ts, localAttributes(local.network, local.host, { scraper }));
    }
  });
};

/** Register the chain-wide (host-less) metrics. */
const registerGlobalMetrics = (meter: Meter, config: AgentConfig): void => {
  const entryQueueLength = meter.createObservableGauge(
    metricName("global_entry_queue_length"),
    { description: "Total attesters waiting in the global rollup entry queue" },
  );
  entryQueueLength.addCallback((result) => {
    const { global } = getAgentState();
    if (global.entryQueue) {
      result.observe(Number(global.entryQueue.queueLength), globalAttributes(global.network));
    }
  });

  const entryQueueLastArrival = meter.createObservableGauge(
    metricName("global_entry_queue_last_attester_timestamp"),
    {
      description: "Estimated unix timestamp the last attester in the global entry queue activates",
      unit: "s",
    },
  );
  entryQueueLastArrival.addCallback((result) => {
    const { global } = getAgentState();
    if (global.entryQueue?.lastAttesterArrivalTimestamp != null) {
      result.observe(
        global.entryQueue.lastAttesterArrivalTimestamp,
        globalAttributes(global.network),
      );
    }
  });

  const providerQueueLength = meter.createObservableGauge(
    metricName("global_provider_queue_length"),
    { description: "Length of a staking provider's queue (per registry)" },
  );
  providerQueueLength.addCallback((result) => {
    const { global } = getAgentState();
    for (const provider of Object.values(global.registries)) {
      result.observe(
        Number(provider.queueLength),
        globalAttributes(global.network, { registry: provider.registry }),
      );
    }
  });

  const providerNextArrival = meter.createObservableGauge(
    metricName("global_provider_next_arrival_timestamp"),
    {
      description: "Estimated unix timestamp the provider's next queued attester activates",
      unit: "s",
    },
  );
  providerNextArrival.addCallback((result) => {
    const { global } = getAgentState();
    for (const provider of Object.values(global.registries)) {
      if (provider.nextArrivalTimestamp != null) {
        result.observe(
          provider.nextArrivalTimestamp,
          globalAttributes(global.network, { registry: provider.registry }),
        );
      }
    }
  });

  const globalScraped = meter.createObservableGauge(
    metricName("global_last_scraped_timestamp"),
    { description: "Unix timestamp of the last successful global scrape", unit: "s" },
  );
  globalScraped.addCallback((result) => {
    const { global } = getAgentState();
    for (const [scraper, ts] of global.lastScraped) {
      result.observe(ts, globalAttributes(global.network, { scraper }));
    }
  });

  // ── global: public payout audit freshness ───────────────────────────────
  const payoutAuditAttributes = (): Attributes | null => {
    const { global } = getAgentState();
    const audit = global.payoutAudit;
    if (!audit) return null;
    return globalAttributes(global.network, {
      repo: audit.repo,
      branch: audit.branch,
      file: audit.file,
      run_id: audit.runId,
      provider_id: audit.providerId,
    });
  };

  const payoutAuditPublished = meter.createObservableGauge(
    metricName("payout_audit_latest_published_timestamp"),
    {
      description:
        "Unix timestamp of the latest GitHub commit touching the latest public payout audit file (fallback: audit finishedAt/startedAt)",
      unit: "s",
    },
  );
  payoutAuditPublished.addCallback((result) => {
    const { global } = getAgentState();
    const attrs = payoutAuditAttributes();
    if (global.payoutAudit && attrs) {
      result.observe(global.payoutAudit.publishedTimestamp, attrs);
    }
  });

  const payoutAuditAuditTimestamp = meter.createObservableGauge(
    metricName("payout_audit_latest_audit_timestamp"),
    { description: "Unix timestamp embedded in the latest payout audit JSON", unit: "s" },
  );
  payoutAuditAuditTimestamp.addCallback((result) => {
    const { global } = getAgentState();
    const attrs = payoutAuditAttributes();
    if (global.payoutAudit && attrs) {
      result.observe(global.payoutAudit.auditTimestamp, attrs);
    }
  });

  const payoutAuditFromEpoch = meter.createObservableGauge(
    metricName("payout_audit_latest_from_epoch"),
    { description: "fromEpoch covered by the latest public payout audit" },
  );
  payoutAuditFromEpoch.addCallback((result) => {
    const { global } = getAgentState();
    const attrs = payoutAuditAttributes();
    if (global.payoutAudit && attrs) {
      result.observe(global.payoutAudit.fromEpoch, attrs);
    }
  });

  const payoutAuditToEpoch = meter.createObservableGauge(
    metricName("payout_audit_latest_to_epoch"),
    { description: "toEpoch covered by the latest public payout audit" },
  );
  payoutAuditToEpoch.addCallback((result) => {
    const { global } = getAgentState();
    const attrs = payoutAuditAttributes();
    if (global.payoutAudit && attrs) {
      result.observe(global.payoutAudit.toEpoch, attrs);
    }
  });

  const payoutAuditFiles = meter.createObservableGauge(
    metricName("payout_audit_files_total"),
    { description: "Number of payout audit JSON files discovered in the public audit repository" },
  );
  payoutAuditFiles.addCallback((result) => {
    const { global } = getAgentState();
    const audit = global.payoutAudit;
    if (audit) {
      result.observe(audit.filesTotal, globalAttributes(global.network, { repo: audit.repo, branch: audit.branch }));
    }
  });

  // ── global: staking rewards (Part 2 Phase A) ────────────────────────────
  if (config.rewardsEnabled) {
    const rewardsPending = meter.createObservableGauge(
      metricName("staking_rewards_pending_aztec"),
      { description: "Pending sequencer rewards for a coinbase, in whole AZTEC", unit: "AZTEC" },
    );
    rewardsPending.addCallback((result) => {
      const { global } = getAgentState();
      for (const reward of global.rewards.values()) {
        result.observe(
          reward.pendingAztec,
          globalAttributes(global.network, { coinbase: reward.coinbase }),
        );
      }
    });

    const rewardsOurShare = meter.createObservableGauge(
      metricName("staking_rewards_our_share_aztec"),
      {
        description: "Our portion of pending rewards for a coinbase, in whole AZTEC",
        unit: "AZTEC",
      },
    );
    rewardsOurShare.addCallback((result) => {
      const { global } = getAgentState();
      for (const reward of global.rewards.values()) {
        result.observe(
          reward.ourShareAztec,
          globalAttributes(global.network, { coinbase: reward.coinbase }),
        );
      }
    });

  }
};
