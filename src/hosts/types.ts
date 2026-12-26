/**
 * Code host abstraction.
 *
 * The pipeline only knows about this interface, so GitHub today and Forgejo
 * (git.cashu.dev) later are drop-in adapters. Everything host-specific lives
 * behind it.
 */

import type { DependencyScope } from "../schema.js";

export interface RepoMeta {
  stars?: number;
  forks?: number;
  openIssues?: number;
  contributors?: number;
  createdAt?: string;
  pushedAt?: string;
  lastCommit?: string;
  lastRelease?: string;
  archived?: boolean;
  releases?: number;
  language?: string;
  /** owner/repo of the upstream, when the host says this is a fork */
  forkOf?: string;
  /** newest stable version tag */
  latestVersion?: string;
  /** current owner/repo, when the host redirected us */
  movedTo?: string;
  /** the website the repo's owner set on it */
  homepage?: string;
  topics?: string[];
}

/** A read that distinguishes "gone" from "could not be read this time". */
export type HostRead<T> =
  | { status: "ok"; value: T }
  | { status: "missing" }
  | { status: "failed" };

export interface RawDependency {
  /** package manager, normalized to a registry id where possible */
  manager: string;
  /** e.g. "@cashu/cashu-ts", "cdk", "cashu" */
  name: string;
  /** declared requirement string, e.g. "^0.15.0" */
  requirements: string;
  /** manifest filename this came from */
  manifest: string;
  scope: DependencyScope;
  /** owner/repo, when the declaration names a repository rather than a registry package */
  repo?: string;
  /** asserted in overrides/edges.yaml rather than read from a manifest */
  curated?: boolean;
}

/** A package a repo itself defines. */
export interface PublishedPackage {
  /** Declares a binary or console script in its manifest. */
  cli?: boolean;
  manager: string;
  name: string;
  version?: string;
  manifest: string;
  /** defined here but never released (a private workspace package) */
  internal?: boolean;
}

export interface RepoContents {
  dependencies: RawDependency[];
  publishes: PublishedPackage[];
  /** manifests read; 0 means we had nothing to read dependencies from */
  manifests: number;
  failed: string[];
}

export interface CodeHost {
  id: string;
  /** A human-readable link to a file on the default branch. */
  fileUrl?(repo: string, path: string): string;
  /** owner/repo */
  fetchRepoMeta(repo: string): Promise<HostRead<RepoMeta>>;
  fetchContents(repo: string): Promise<HostRead<RepoContents>>;
  /** optional: distinct contributor count, if the host can provide it cheaply */
  fetchContributors?(repo: string): Promise<number | undefined>;
  /** platforms the repo's files show it is built for (ios, android, web, desktop, extension). After fetchContents. */
  platformHints?(repo: string): string[];
  /** every file path in the repo. After fetchContents; empty if its tree was not read. */
  listFiles?(repo: string): string[];
  /** one file's text, by exact path. After fetchContents. */
  readFile?(repo: string, path: string): Promise<string | undefined>;
  /** is this exact path in the repo? Undefined if its tree was not read. After fetchContents has run. */
  hasFile?(repo: string, path: string): boolean | undefined;
  /** first source file whose path and text both match, after fetchContents has run */
  findSource(repo: string, path: RegExp, text: RegExp): Promise<string | undefined>;
}

export function fileUrl(host: Partial<CodeHost>, repo: string, path: string): string | undefined {
  if (host.fileUrl) return host.fileUrl(repo, path);
  if (host.id && host.id !== "github") return undefined;
  return "https://github.com/" + repo + "/blob/HEAD/" + path.split("/").map(encodeURIComponent).join("/");
}
