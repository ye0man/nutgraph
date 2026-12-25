import http from "node:http";
import https from "node:https";
import { SocksProxyAgent } from "socks-proxy-agent";

export function normalizeNetwork(value: unknown): string | undefined {
  const network = typeof value === "string" ? value.trim().toLowerCase() : "";
  return ["mainnet", "testnet", "signet", "regtest"].includes(network) ? network : undefined;
}

export interface MintInfo {
  url: string;
  pubkey: string;
  name?: string;
  version?: string;
  nuts: number[];
  /** units of the mint and melt methods it advertises */
  units: string[];
  motd?: string;
  tosUrl?: string;
  network?: string;
}

export interface ProbeOptions {
  timeoutMs?: number;
  /** e.g. "socks5h://127.0.0.1:9050" -- required to reach .onion mints */
  socksProxy?: string;
  networkHint?: string;
}

/**
 * Canonical mint URL. The path is part of a mint's identity: one host can serve
 * several mints (https://mint.minibits.cash/Bitcoin), each with its own /v1/info.
 */
export function normalizeMintUrl(url: string): string | undefined {
  try {
    const u = new URL(url.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    const path = u.pathname.replace(/\/v1\/info\/?$/, "").replace(/\/+$/, "");
    return `${u.protocol}//${u.host}${path}`;
  } catch {
    return undefined;
  }
}

/**
 * Split a NUT-06 version string, "Nutshell/0.22.1", into who and which. A bare
 * version has no implementation; a bare word has no version.
 */
export function parseMintVersion(raw: string | undefined): { software?: string; version?: string } {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return {};
  const slash = text.indexOf("/");
  if (slash > 0) {
    const version = text.slice(slash + 1).trim().replace(/^v(?=\d)/, "");
    return { software: text.slice(0, slash).trim(), ...(version ? { version } : {}) };
  }
  return /^v?\d/.test(text) ? { version: text.replace(/^v(?=\d)/, "") } : { software: text };
}

/** Units named by the mint (NUT-04) and melt (NUT-05) methods in a /v1/info `nuts` object. */
export function unitsOf(nuts: Record<string, unknown> | undefined): string[] {
  const units = new Set<string>();
  for (const key of ["4", "5"]) {
    const methods = (nuts?.[key] as { methods?: unknown } | undefined)?.methods;
    if (!Array.isArray(methods)) continue;
    for (const m of methods) {
      const unit = (m as { unit?: unknown } | null)?.unit;
      if (typeof unit === "string" && unit.trim()) units.add(unit.trim().toLowerCase());
    }
  }
  return [...units].sort();
}

/**
 * Probe a mint's NUT-06 /v1/info. Clearnet uses fetch; .onion requires a SOCKS
 * proxy (Tor). Returns undefined for anything that is not a live mint.
 */
export async function probeMint(rawUrl: string, opts: ProbeOptions = {}): Promise<MintInfo | undefined> {
  const { timeoutMs = 8000, socksProxy, networkHint } = opts;
  const url = normalizeMintUrl(rawUrl);
  if (!url) return undefined;

  const isOnion = new URL(url).hostname.endsWith(".onion");
  let text: string | undefined;
  if (isOnion) {
    if (!socksProxy) return undefined;
    text = await httpGet(`${url}/v1/info`, socksProxy, timeoutMs);
  } else {
    text = await fetchGet(`${url}/v1/info`, timeoutMs);
  }
  if (!text) return undefined;

  let info: {
    network?: unknown;
    name?: string;
    pubkey?: string;
    version?: string;
    nuts?: Record<string, unknown>;
    motd?: string;
    tos_url?: string;
  };
  try {
    info = JSON.parse(text) as typeof info;
  } catch {
    return undefined;
  }
  if (!info.pubkey) return undefined;
  const nuts = Object.keys(info.nuts ?? {})
    .map((k) => Number(k))
    .filter((n) => Number.isFinite(n));

  return {
    url,
    pubkey: info.pubkey.toLowerCase(),
    name: info.name,
    version: info.version,
    nuts,
    units: unitsOf(info.nuts),
    motd: info.motd,
    tosUrl: info.tos_url,
    network: normalizeNetwork(info.network) ?? normalizeNetwork(networkHint) ??
      (/testnut|test\./i.test(url) ? "testnet" : undefined),
  };
}

async function fetchGet(url: string, timeoutMs: number): Promise<string | undefined> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(url, { signal: controller.signal, headers: { "user-agent": "nutgraph/0.0.1" } });
    clearTimeout(timer);
    if (!res.ok) return undefined;
    return await res.text();
  } catch {
    return undefined;
  }
}

function httpGet(url: string, socksProxy: string, timeoutMs: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    let agent: http.Agent;
    try {
      agent = new SocksProxyAgent(socksProxy);
    } catch {
      resolve(undefined);
      return;
    }
    const mod: typeof http = url.startsWith("https") ? (https as unknown as typeof http) : http;
    const req = mod.get(url, { agent, timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        resolve(undefined);
        return;
      }
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve(data));
    });
    req.on("error", () => resolve(undefined));
    req.on("timeout", () => {
      req.destroy();
      resolve(undefined);
    });
  });
}
