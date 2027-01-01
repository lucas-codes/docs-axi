export interface PackageRequest {
  kind: "package";
  /** An import specifier, such as `zod`, `zod/v3` or `@scope/name/sub`. */
  specifier: string;
  query: string;
  /** Absolute or cwd-relative path of the file or directory that does the importing. */
  from: string;
  /** Exact target version. Reads the public registry instead of the consumer's install. */
  version?: string;
  /** Export conditions. Defaults to `["import", "node", "module-sync"]`; `default` always applies. */
  conditions?: readonly string[];
  /** Approximate output budget, 200 to 20000. Defaults to 2000. */
  tokens?: number;
}

export interface CommandRequest {
  kind: "command";
  command: string;
  subcommand?: string;
  query: string;
  from: string;
  /** Allows running `<command> --version` and `--help`. npm and pnpm are pre-trusted. */
  trust?: boolean;
  tokens?: number;
}

export type LookupRequest = PackageRequest | CommandRequest;

export interface PackageIdentity {
  kind: "package";
  specifier: string;
  name: string;
  version: string;
  /** `.` or `./v3`. */
  subpath: string;
  conditions: string[];
  /** Which question the version answers: what runs now, what a clean install gets, or what was asked. */
  target: "installed" | "locked" | "explicit";
  /** Absolute directory whose resolution was used. */
  consumer: string;
  /** Where the version was read: a manifest path, a lockfile path, or `request`. */
  versionSource: string;
  installedVersion?: string;
  lockedVersion?: string;
  patched: boolean;
  entry: { runtime?: string; types?: string };
}

export interface CommandIdentity {
  kind: "command";
  command: string;
  version: string;
  executable: string;
  consumer: string;
  /** Exact version from the consumer's `packageManager` field. */
  pinnedVersion?: string;
}

export type Identity = PackageIdentity | CommandIdentity;

export type Provenance =
  | { type: "file"; file: string }
  | { type: "registry"; url: string; integrity: string }
  | { type: "command"; executable: string; args: string[] };

export interface Snippet {
  text: string;
  /** Package-relative path, or the command line for help output. */
  path: string;
  startLine: number;
  endLine: number;
  /** The package or command the text belongs to. `@types/x` is reported under its own name. */
  subject: { name: string; version: string };
  kind: "types" | "runtime" | "docs" | "help";
  /** `entry` is reachable from the requested subpath. `package` may describe other subpaths. */
  scope: "entry" | "package" | "command";
  source: Provenance;
}

export interface Freshness {
  /** When the bytes were read from their source. A cache hit keeps the original time. */
  observedAt: string;
  immutable: boolean;
  cache: "hit" | "miss" | "bypass";
}

export interface Evidence {
  schemaVersion: 1;
  status: "evidence";
  identity: Identity;
  freshness: Freshness;
  snippets: [Snippet, ...Snippet[]];
  /** Query terms found nowhere in the evidence. */
  unmatched: string[];
  notes: string[];
}

export type MissingReason =
  | "package_not_found"
  | "version_not_published"
  | "subpath_not_exported"
  | "no_match"
  | "patched_not_installed"
  | "not_public"
  | "builtin_module"
  | "command_not_found"
  | "command_not_trusted"
  | "subcommand_not_available"
  | "command_version_mismatch";

export interface Missing {
  schemaVersion: 1;
  status: "missing";
  reason: MissingReason;
  message: string;
  /** Places that were searched. */
  tried: string[];
  /** What to do next, most useful first. */
  next: string[];
  identity?: Identity;
}

export type ErrorCode =
  | "invalid_request"
  | "invalid_lockfile"
  | "invalid_package"
  | "registry_unavailable"
  | "integrity_mismatch"
  | "command_failed"
  | "internal";

export interface LookupError {
  schemaVersion: 1;
  status: "error";
  code: ErrorCode;
  message: string;
  next: string[];
}

export type LookupResult = Evidence | Missing | LookupError;

export interface LookupOptions {
  /** Defaults to `$DOCS_AXI_CACHE_DIR`, then `$XDG_CACHE_HOME/docs-axi`, then `~/.cache/docs-axi`. */
  cacheDir?: string;
  fetch?: typeof globalThis.fetch;
}

/** Expected failures come back as `missing` or `error`. A rejection is a docs-axi bug. */
export function lookup(request: LookupRequest, options?: LookupOptions): Promise<LookupResult>;
