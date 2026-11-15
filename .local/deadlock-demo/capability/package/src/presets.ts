// 按权限预设的配置（`presets.<名>.access`）：
//
// - 顶层 `access` 是**部署基线**；`presets.<名>.access` 按 **rule key**（展开后的路径/模式）覆盖基线里的同名条目
//   （`rw` / `r-` / `--` / `dev` 算同一个 key），没被提到的基线条目照旧继承——预设既能放开基线的拒绝，也能收紧
//   基线的授权。
// - 有会话的入口（子进程 `confine` 与 `writeText` / `editText`）用**这个会话当前预设**的合成规则；
//   当前预设读 `ctx.permissionPresets.current(session)`（`/permission <名>` 选中的那个，含自定义名）；子代理沿
//   `parentSession` 继承父会话的预设。
// - 读入口（上游 `ctx.fs.resolve` / 内容读取方法）**拿不到会话**：取所有来源的拒绝并集，任一预设声明的 `--`
//   对所有预设的读取都生效（宁可多拒，不可静默放行）。
//
// `permission-presets` 不是本包的依赖：headless 部署可以没有它（与 `policy.ts` 读 `ctx.approval` 同一手法）。

import type { Context } from "@deepseek-ai/cordis";
import type { Session, SessionId } from "@deepseek-ai/dsh-session";
import { compileRules, ruleSourceOf, type CompiledRules, type RuleSource } from "./rules.ts";

/** One preset's additional entries, as resolved (the volatile snapshot's array is read-only). */
export interface PresetAccessEntries {
  readonly access?: string | readonly string[];
}

/** The two config layers this module resolves. */
export interface AccessLayers {
  /** Deployment baseline: applies to every preset. */
  readonly access: string | readonly string[] | undefined;
  /** Per-preset additions, keyed by the `/permission <name>` preset name. */
  readonly presets: Readonly<Record<string, PresetAccessEntries>>;
}

/** The piece of `ctx.permissionPresets` this package reads. */
interface PermissionPresetServiceLike {
  /** The effective preset name for one session (`custom` when no configured preset matches). */
  current(session: Session): string;
}

/** The optional permission-preset service; absent in headless deployments. */
function permissionPresetsOf(ctx: Context): PermissionPresetServiceLike | undefined {
  // `ctx.get` 的键面由上游包声明，本包不为一个可选服务引入它的类型（peer 面保持最小）。
  const lookup = ctx.get.bind(ctx) as unknown as (name: string) => unknown;
  return lookup("permissionPresets") as PermissionPresetServiceLike | undefined;
}

/** The session's own permission preset, or `undefined` when it cannot be read yet. */
function ownPreset(ctx: Context, session: Session): string | undefined {
  const presets = permissionPresetsOf(ctx);
  if (presets === undefined) return undefined;
  try {
    return presets.current(session);
  } catch {
    // 投影还没注册完（激活期）或会话还没有权限事实：按"读不到预设"处理，回落部署基线。
    return undefined;
  }
}

/** Guard against a malformed lineage (a cycle would otherwise recurse forever). */
const MAX_LINEAGE_DEPTH = 16;

/**
 * The preset a session should use for sandbox-local rules. A delegated subagent follows its
 * `parentSession` chain so it inherits the delegating session's preset (the child's own projection is
 * usually `custom`: delegation pins approval to `never`, which matches no configured preset). A fork is
 * not a subagent — `origin` must be `'subagent'`, per the Session header contract — and a child whose
 * parent is no longer live keeps its own preset (usually the baseline).
 * @param ctx - the plugin context (sessions and permission presets are optional services).
 * @param session - the session whose rules are being resolved.
 * @param seen - ids already visited on this chain (cycle guard).
 * @returns the inherited or own preset name, or `undefined` for the baseline.
 */
function currentPreset(
  ctx: Context,
  session: Session,
  seen: Set<SessionId> = new Set(),
): string | undefined {
  const { origin, parentSession } = session.header;
  if (origin !== "subagent" || parentSession === undefined) return ownPreset(ctx, session);
  if (seen.has(session.id) || seen.size >= MAX_LINEAGE_DEPTH) return ownPreset(ctx, session);
  seen.add(session.id);
  const parent = ctx.get("sessions")?.get(parentSession);
  return parent === undefined ? ownPreset(ctx, session) : currentPreset(ctx, parent, seen);
}

/**
 * The current preset for a session id, resolved through the session store.
 * @param ctx - the plugin context (the sessions and permission-preset services are optional services).
 * @param sessionId - the session carried by `SandboxExecutionPolicy.sessionId`.
 * @returns the preset name, or `undefined` for agentless calls and unreadable services.
 */
export function currentPresetOf(ctx: Context, sessionId: SessionId | undefined): string | undefined {
  if (sessionId === undefined) return undefined;
  const session = ctx.get("sessions")?.get(sessionId);
  return session === undefined ? undefined : currentPreset(ctx, session);
}

/**
 * A per-session rule resolver for the runtime-context text (which has the session but no policy).
 * @param ctx - the plugin context.
 * @param catalog - the configured layers.
 * @returns the effective rule source for one session.
 */
export function sessionRuleSourceOf(
  ctx: Context,
  catalog: AccessCatalog,
): (session: Session) => RuleSource {
  return (session) => catalog.sourceFor(currentPreset(ctx, session));
}

/**
 * Identity of one access entry for override purposes: the expanded path/pattern text with duplicate and
 * trailing slashes removed. A preset that re-declares this key replaces the baseline entries with the
 * same key (whatever their kind — `--` / `r-` / `rw` / `dev`).
 */
function ruleKey(value: string): string {
  const collapsed = value.trim().replace(/\/{2,}/gu, "/").replace(/^\.\//u, "");
  return collapsed.length > 1 ? collapsed.replace(/\/+$/u, "") : collapsed;
}

/** Drop every entry whose rule key is overridden by the preset layer. */
function withoutKeys(source: RuleSource, keys: ReadonlySet<string>): RuleSource {
  if (keys.size === 0) return source;
  const keep = (values: readonly string[]): string[] =>
    values.filter((value) => !keys.has(ruleKey(value)));
  return {
    allowWrite: keep(source.allowWrite),
    readOnly: keep(source.readOnly),
    deny: keep(source.deny),
    devices: keep(source.devices),
  };
}

/** First occurrence wins: preset entries repeat baseline lines often enough to matter in the prompt text. */
function unique(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

/** Resolves the volatile config layers into rule sources, once per call (edits apply on the next compile). */
export class AccessCatalog {
  constructor(
    private readonly layers: () => AccessLayers,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  /** The deployment baseline every preset eats. */
  baseline(): RuleSource {
    return ruleSourceOf(this.layers().access, this.env);
  }

  /**
   * The effective rules for one preset: the baseline, minus every entry the preset re-declares (same rule
   * key, any kind), plus the preset's own entries. A preset can therefore loosen a baseline `--` / `r-`
   * or tighten a baseline `rw`; entries it does not mention stay inherited.
   * @param preset - the current preset name; `undefined`/`custom`/an unknown name eats the baseline alone.
   * @returns the merged rule source.
   */
  sourceFor(preset: string | undefined): RuleSource {
    const layers = this.layers();
    const entry =
      preset !== undefined && Object.hasOwn(layers.presets, preset)
        ? layers.presets[preset]
        : undefined;
    if (entry === undefined) return ruleSourceOf(layers.access, this.env);
    const baseline = ruleSourceOf(layers.access, this.env);
    const extra = ruleSourceOf(entry.access, this.env);
    const overridden = new Set(
      [...extra.allowWrite, ...extra.readOnly, ...extra.deny, ...extra.devices].map(ruleKey),
    );
    const kept = withoutKeys(baseline, overridden);
    return {
      allowWrite: unique([...kept.allowWrite, ...extra.allowWrite]),
      readOnly: unique([...kept.readOnly, ...extra.readOnly]),
      deny: unique([...kept.deny, ...extra.deny]),
      devices: unique([...kept.devices, ...extra.devices]),
    };
  }

  /** Baseline plus each configured preset's effective source (the degraded-capability warning surface). */
  sources(): readonly RuleSource[] {
    const layers = this.layers();
    return [
      ruleSourceOf(layers.access, this.env),
      ...Object.keys(layers.presets).map((preset) => this.sourceFor(preset)),
    ];
  }

  /**
   * The read entry's fail-closed deny set: baseline plus every preset's additional `--` entries.
   * Preset overrides do NOT apply here: the read entry has no session, so dropping a denial one preset
   * overrides would let every other preset read it. Reads stay conservative (see the read-entry debt).
   * @returns a rule source with only denies (read has no write/read-only/device effect).
   */
  readSource(): RuleSource {
    const layers = this.layers();
    const baseline = ruleSourceOf(layers.access, this.env);
    const extras = Object.values(layers.presets).flatMap(
      (entry) => ruleSourceOf(entry.access, this.env).deny,
    );
    return { allowWrite: [], readOnly: [], deny: unique([...baseline.deny, ...extras]), devices: [] };
  }
}

/** Compiles and caches rule sources per workspace + preset; a volatile edit invalidates by key. */
export class RuleRuntime {
  private readonly compiled = new Map<string, CompiledRules>();

  constructor(private readonly catalog: AccessCatalog) {}

  /**
   * The effective compiled rules for one session preset.
   * @param workspaceRoot - the session workspace the relative rule paths resolve against.
   * @param preset - the session's current preset name, when known.
   * @returns the compiled rules.
   */
  rulesFor(workspaceRoot: string, preset: string | undefined): CompiledRules {
    const source = this.catalog.sourceFor(preset);
    return this.cached(`${workspaceRoot}\u0000${preset ?? ""}\u0000${JSON.stringify(source)}`, source, workspaceRoot);
  }

  /**
   * The compiled deny set the read entry enforces (no session is available there).
   * @param workspaceRoot - the deployment workspace root the relative rule paths resolve against.
   * @returns the compiled union deny rules.
   */
  readRulesFor(workspaceRoot: string): CompiledRules {
    const source = this.catalog.readSource();
    return this.cached(`${workspaceRoot}\u0000\u0001read\u0000${JSON.stringify(source)}`, source, workspaceRoot);
  }

  private cached(key: string, source: RuleSource, workspaceRoot: string): CompiledRules {
    const hit = this.compiled.get(key);
    if (hit !== undefined) return hit;
    const compiled = compileRules(source, workspaceRoot);
    this.compiled.set(key, compiled);
    return compiled;
  }
}
