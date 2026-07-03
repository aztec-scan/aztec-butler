/**
 * Public payout-audit scraper.
 *
 * Reads the public GitHub audit repository and records the latest audit's
 * publication timestamp + covered epoch range. This replaces the old standalone
 * monitoring_server exporter so the already-deployed global aztec-butler agent
 * owns the metric source.
 */

import { AbstractScraper } from "../../server/scrapers/base-scraper.js";
import type { AgentConfig } from "../config.js";
import { getAgentState, markScraped, type PayoutAuditState } from "../state.js";

export interface GitHubContentItem {
  name: string;
  path: string;
  download_url: string | null;
  html_url: string;
  type: string;
}

interface GitHubCommitItem {
  commit?: {
    committer?: { date?: string };
    author?: { date?: string };
  };
}

interface AuditJson {
  runId?: unknown;
  providerId?: unknown;
  fromEpoch?: unknown;
  toEpoch?: unknown;
  finishedAt?: unknown;
  startedAt?: unknown;
}

export interface AuditFileCandidate extends GitHubContentItem {
  fromEpoch: number;
  toEpoch: number;
}

export interface LatestPayoutAudit {
  repo: string;
  branch: string;
  path: string;
  file: string;
  htmlUrl: string;
  runId: string;
  providerId: string;
  fromEpoch: number;
  toEpoch: number;
  publishedTimestamp: number;
  auditTimestamp: number;
  filesTotal: number;
}

const USER_AGENT = "aztec-butler-payout-audit-scraper/1.0";
const AUDIT_FILE_RE = /^epoch-(\d+)-(\d+)-.+\.json$/;

const parseTimestamp = (value: unknown, field: string): number => {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Audit JSON field ${field} is missing or not a string.`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new Error(`Audit JSON field ${field} is not a valid timestamp: ${value}`);
  }
  return Math.floor(ms / 1000);
};

const parseIntegerField = (value: unknown, field: string): number => {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error(`Audit JSON field ${field} is missing or not a number/string.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Audit JSON field ${field} is not a non-negative integer: ${String(value)}`);
  }
  return parsed;
};

const parseStringField = (value: unknown, field: string): string => {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Audit JSON field ${field} is missing or not a string.`);
  }
  return value.trim();
};

export const auditCandidateFromContent = (item: GitHubContentItem): AuditFileCandidate | null => {
  if (item.type !== "file" || item.name.endsWith(".safe.json")) return null;
  const match = AUDIT_FILE_RE.exec(item.name);
  if (!match) return null;
  return {
    ...item,
    fromEpoch: Number(match[1]),
    toEpoch: Number(match[2]),
  };
};

export const selectLatestAuditFile = (items: GitHubContentItem[]): AuditFileCandidate => {
  const candidates = items
    .map(auditCandidateFromContent)
    .filter((item): item is AuditFileCandidate => item !== null)
    .sort((a, b) => b.toEpoch - a.toEpoch || b.fromEpoch - a.fromEpoch || a.name.localeCompare(b.name));

  const latest = candidates[0];
  if (!latest) {
    throw new Error("No epoch-<from>-<to>-*.json payout audit files found.");
  }
  return latest;
};

const githubUrl = (path: string, params: Record<string, string>): string => {
  const url = new URL(`https://api.github.com/${path.replace(/^\/+/, "")}`);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return url.toString();
};

const fetchJson = async <T>(url: string): Promise<T> => {
  const response = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": USER_AGENT,
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!response.ok) {
    throw new Error(`GET ${url} failed with HTTP ${response.status} ${response.statusText}`);
  }
  return (await response.json()) as T;
};

const latestCommitTimestamp = async (repo: string, branch: string, filePath: string): Promise<number | null> => {
  const commits = await fetchJson<GitHubCommitItem[]>(
    githubUrl(`repos/${repo}/commits`, { sha: branch, path: filePath, per_page: "1" }),
  );
  const rawDate = commits[0]?.commit?.committer?.date ?? commits[0]?.commit?.author?.date;
  if (!rawDate) return null;
  const ms = Date.parse(rawDate);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
};

export const fetchLatestPayoutAudit = async (config: AgentConfig): Promise<LatestPayoutAudit> => {
  const repo = config.payoutAuditRepo;
  const branch = config.payoutAuditBranch;
  const runsPath = config.payoutAuditRunsPath;
  const contents = await fetchJson<GitHubContentItem[]>(
    githubUrl(`repos/${repo}/contents/${runsPath}`, { ref: branch }),
  );
  if (!Array.isArray(contents)) {
    throw new Error(`GitHub contents response for ${repo}/${runsPath} was not a file list.`);
  }

  const candidates = contents
    .map(auditCandidateFromContent)
    .filter((item): item is AuditFileCandidate => item !== null);
  const latest = selectLatestAuditFile(contents);
  if (!latest.download_url) {
    throw new Error(`Latest audit file ${latest.path} has no download_url.`);
  }

  const audit = await fetchJson<AuditJson>(latest.download_url);
  const auditTimestamp = parseTimestamp(audit.finishedAt ?? audit.startedAt, "finishedAt/startedAt");
  const publishedTimestamp =
    (await latestCommitTimestamp(repo, branch, latest.path)) ?? auditTimestamp;

  return {
    repo,
    branch,
    path: latest.path,
    file: latest.name,
    htmlUrl: latest.html_url,
    runId: parseStringField(audit.runId, "runId"),
    providerId: parseStringField(audit.providerId, "providerId"),
    fromEpoch: parseIntegerField(audit.fromEpoch, "fromEpoch"),
    toEpoch: parseIntegerField(audit.toEpoch, "toEpoch"),
    publishedTimestamp,
    auditTimestamp,
    filesTotal: candidates.length,
  };
};

export class PayoutAuditScraper extends AbstractScraper {
  readonly name = "payout_audit";
  readonly network: string;

  constructor(private readonly config: AgentConfig) {
    super();
    this.network = config.network;
  }

  async scrape(): Promise<void> {
    const latest = await fetchLatestPayoutAudit(this.config);
    const state = getAgentState();
    const next: PayoutAuditState = {
      ...latest,
      lastUpdated: new Date(),
    };
    state.global.payoutAudit = next;
    markScraped("global", this.name);
    console.log(
      `[${this.name}] latest=${latest.file} epochs=${latest.fromEpoch}-${latest.toEpoch} ` +
        `published=${new Date(latest.publishedTimestamp * 1000).toISOString()}`,
    );
  }
}
