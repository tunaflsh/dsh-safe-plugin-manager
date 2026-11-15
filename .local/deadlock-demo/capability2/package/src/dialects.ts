import { realpath, stat } from "node:fs/promises";
import { sep } from "node:path";
import { isEmptyRules, type CompiledRules } from "./rules.ts";

export type SandboxDialect = "seatbelt" | "bwrap" | "landlock" | "windows-acl";

const SEPARATOR = "--";

export interface DialectCapabilities {
  readonly allowWrite: boolean;

  readonly readOnly: boolean;

  readonly denyReadWrite: boolean;

  readonly denyWriteOnly: boolean;
}

export const DIALECT_CAPABILITIES: Record<SandboxDialect, DialectCapabilities> = {
  seatbelt: { allowWrite: true, readOnly: true, denyReadWrite: true, denyWriteOnly: false },
  bwrap: { allowWrite: true, readOnly: true, denyReadWrite: true, denyWriteOnly: false },
  landlock: { allowWrite: true, readOnly: false, denyReadWrite: false, denyWriteOnly: false },
  "windows-acl": { allowWrite: false, readOnly: false, denyReadWrite: false, denyWriteOnly: false },
};

function isUnder(path: string, root: string): boolean {
  if (path === root) return true;
  return path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

function separatorIndex(argv: readonly string[]): number {
  const index = argv.indexOf(SEPARATOR);
  if (index === -1) {
    throw new Error("sandbox rules: the confined argv carries no `--` separator to extend");
  }
  return index;
}

export function dialectOf(argv: readonly string[]): SandboxDialect | undefined {
  const separator = argv.indexOf(SEPARATOR);
  const runner = separator === -1 ? argv : argv.slice(0, separator);
  if (runner.includes("-p")) return "seatbelt";
  if (runner[0] === "bwrap") return "bwrap";
  if (runner.includes("--workspace")) return "windows-acl";
  if (runner.includes("--ro") || runner.includes("--rw")) return "landlock";
  return undefined;
}

/**
 * Drop bwrap's `--unshare-pid` so the confined command keeps the caller's PID namespace.
 *
 * The upstream profile hardcodes the flag; this is the only seam that can undo it. The separator is the
 * boundary — arguments after `--` belong to the command and are never inspected. Non-bwrap dialects pass
 * through unchanged (they never created a private PID namespace to begin with).
 *
 * Keeping the caller's namespace is an isolation opt-out: the command can see and signal same-UID host
 * processes. `--unshare-all` / `--pidns` cannot be split safely here, so they fail loud instead of silently
 * keeping a private (or a foreign) namespace.
 * @param argv - the confined argv returned by the upstream provider.
 * @returns the same argv with every runner-side `--unshare-pid` removed.
 */
export function keepCallerPidNamespace(argv: readonly string[]): string[] {
  if (dialectOf(argv) !== "bwrap") return [...argv];
  const separator = separatorIndex(argv);
  const runner = argv.slice(0, separator);
  const pinned = runner.find((arg) => arg === "--unshare-all" || arg === "--pidns");
  if (pinned !== undefined) {
    throw new Error(
      `sandbox: hostPid cannot be honored because the bwrap runner uses ${pinned}; ` +
        "list the individual --unshare-* flags instead, without --unshare-pid or --pidns",
    );
  }
  return [...runner.filter((arg) => arg !== "--unshare-pid"), ...argv.slice(separator)];
}

function sbplString(value: string): string {
  return `"${value.replaceAll("\\", String.raw`\\`).replaceAll('"', String.raw`\"`)}"`;
}

function sbplRegexBody(source: string): string {
  if (source.includes('"')) {
    throw new Error(
      `sandbox rules: deny pattern ${JSON.stringify(source)} cannot be expressed in a Seatbelt profile`,
    );
  }
  return source;
}

function extendSeatbelt(argv: readonly string[], rules: CompiledRules): string[] {
  const index = argv.indexOf("-p");
  const profile = index === -1 ? undefined : argv[index + 1];
  if (profile === undefined) {
    throw new Error("sandbox rules: the Seatbelt runner argv carries no `-p` profile to extend");
  }
  const additions = [
    ...rules.allowRoots.map((root) => `(allow file-write* (subpath ${sbplString(root)}))`),
    ...rules.readOnlySubtrees.map((path) => `(deny file-write* (subpath ${sbplString(path)}))`),
    ...rules.readOnlyPatterns.map(
      (pattern) => `(deny file-write* (regex #"${sbplRegexBody(pattern.source)}"))`,
    ),
    ...rules.denySubtrees.map(
      (path) => `(deny file-read* file-write* (subpath ${sbplString(path)}))`,
    ),
    ...rules.denyPatterns.map(
      (pattern) => `(deny file-read* file-write* (regex #"${sbplRegexBody(pattern.source)}"))`,
    ),
  ];
  const extended = `${profile} ${additions.join(" ")}`;
  return [...argv.slice(0, index + 1), extended, ...argv.slice(index + 2)];
}

async function extendBwrap(argv: readonly string[], rules: CompiledRules): Promise<string[]> {
  const separator = separatorIndex(argv);
  const additions: string[] = [];
  for (const root of rules.allowRoots) additions.push("--bind-try", root, root);
  for (const path of rules.readOnlySubtrees) additions.push("--ro-bind-try", path, path);
  for (const path of rules.devices) additions.push("--dev-bind-try", path, path);

  const directories: string[] = [];
  const others: string[] = [];
  for (const path of rules.denySubtrees) {
    let canonical: string;
    try {
      canonical = await realpath(path);
    } catch {
      continue;
    }
    try {
      if ((await stat(canonical)).isDirectory()) directories.push(canonical);
      else others.push(canonical);
    } catch {
      continue;
    }
  }

  const outermost = directories.filter(
    (path) => !directories.some((other) => other !== path && isUnder(path, other)),
  );
  for (const directory of outermost.sort(
    (left, right) => left.length - right.length || left.localeCompare(right),
  )) {
    additions.push("--tmpfs", directory, "--remount-ro", directory);
  }
  for (const path of others
    .filter((other) => !outermost.some((directory) => isUnder(other, directory)))
    .sort((left, right) => left.localeCompare(right))) {
    additions.push("--ro-bind", "/dev/null", path);
  }

  return [...argv.slice(0, separator), ...additions, ...argv.slice(separator)];
}

function extendLandlock(argv: readonly string[], rules: CompiledRules): string[] {
  const separator = separatorIndex(argv);
  const additions = rules.allowRoots.flatMap((root) => ["--rw", root]);
  return [...argv.slice(0, separator), ...additions, ...argv.slice(separator)];
}

export async function extendConfinedArgv(
  argv: readonly string[],
  rules: CompiledRules,
): Promise<string[]> {
  if (isEmptyRules(rules)) return [...argv];
  const dialect = dialectOf(argv);
  if (dialect === undefined) {
    throw new Error(
      "sandbox rules: cannot extend an unrecognized sandbox runner argv; drop allowWrite/deny or configure a bwrap-compatible runnerCommand",
    );
  }
  switch (dialect) {
    case "seatbelt":
      return extendSeatbelt(argv, rules);
    case "bwrap":
      return extendBwrap(argv, rules);
    case "landlock":
      return extendLandlock(argv, rules);
    case "windows-acl":
      return [...argv];
  }
}
