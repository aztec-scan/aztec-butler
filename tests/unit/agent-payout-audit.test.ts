import assert from "node:assert/strict";
import test from "node:test";
import {
  auditCandidateFromContent,
  fetchLatestPayoutAudit,
  selectLatestAuditFile,
  type GitHubContentItem,
} from "../../src/agent/scrapers/payout-audit-scraper.js";
import { buildAgentConfig } from "../../src/agent/config.js";

const content = (name: string): GitHubContentItem => ({
  name,
  path: `runs/${name}`,
  download_url: `https://raw.example/${name}`,
  html_url: `https://github.example/${name}`,
  type: "file",
});

test("auditCandidateFromContent accepts audit JSON and ignores Safe JSON", () => {
  assert.deepEqual(auditCandidateFromContent(content("epoch-4105-4368-run.json"))?.toEpoch, 4368);
  assert.equal(auditCandidateFromContent(content("epoch-4105-4368-run.safe.json")), null);
  assert.equal(auditCandidateFromContent(content("notes.json")), null);
});

test("selectLatestAuditFile picks highest covered toEpoch", () => {
  const latest = selectLatestAuditFile([
    content("epoch-3943-4104-a.json"),
    content("epoch-4105-4368-b.json"),
    content("epoch-4105-4368-b.safe.json"),
  ]);
  assert.equal(latest.name, "epoch-4105-4368-b.json");
  assert.equal(latest.fromEpoch, 4105);
  assert.equal(latest.toEpoch, 4368);
});

test("fetchLatestPayoutAudit uses commit timestamp and audit metadata", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) => {
    const href = String(url);
    if (href.includes("/contents/runs")) {
      return Response.json([
        content("epoch-3943-4104-a.json"),
        content("epoch-4105-4368-b.json"),
      ]);
    }
    if (href === "https://raw.example/epoch-4105-4368-b.json") {
      return Response.json({
        runId: "run-b",
        providerId: "4",
        fromEpoch: "4105",
        toEpoch: "4368",
        finishedAt: "2026-06-29T09:02:57.910Z",
      });
    }
    if (href.includes("/commits")) {
      return Response.json([{ commit: { committer: { date: "2026-06-30T10:00:00Z" } } }]);
    }
    throw new Error(`Unexpected fetch URL: ${href}`);
  }) as typeof fetch;

  try {
    const config = buildAgentConfig(
      {
        ETHEREUM_CHAIN_ID: "1",
        ETHEREUM_NODE_URL: "https://eth.example",
        AZTEC_NODE_URL: "https://aztec.example",
      },
      "mainnet",
      "global",
    );
    const latest = await fetchLatestPayoutAudit(config);
    assert.equal(latest.file, "epoch-4105-4368-b.json");
    assert.equal(latest.runId, "run-b");
    assert.equal(latest.providerId, "4");
    assert.equal(latest.fromEpoch, 4105);
    assert.equal(latest.toEpoch, 4368);
    assert.equal(latest.filesTotal, 2);
    assert.equal(latest.publishedTimestamp, 1782813600);
    assert.equal(latest.auditTimestamp, 1782723777);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
