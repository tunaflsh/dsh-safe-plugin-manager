import type { Context } from "@deepseek-ai/cordis";
import { FsError } from "@deepseek-ai/dsh-fs";
import type {
  FsDirEntry,
  FsEditOutcome,
  FsEditRequest,
  FsTarget,
  FsVersion,
  FsWriteIntent,
  FsWriteOutcome,
} from "@deepseek-ai/dsh-fs";
import { LocalFileSystem } from "@deepseek-ai/dsh-fs-local";
import { upstreamConfigOf, type ResolvedConfig } from "./config.ts";
import type { SandboxExecutionPolicy, SandboxMode } from "@deepseek-ai/dsh-sandbox";
import type {} from "@deepseek-ai/dsh-sandbox-policy";
import { isPathUnder } from "./containment.ts";
import { currentPresetOf, type RuleRuntime } from "./presets.ts";
import {
  isDenied,
  isReadOnly,
  writableRootsWith,
  type CompiledRules,
} from "./rules.ts";

// 规则源按**会话当前预设**现场重算（`access` / `presets` 是 volatile 引用，页面改完下一次编译就是新规则）。
// 解析入口没有会话（上游 `ctx.fs.resolve` 只带 cwd），所以它只做路径解析、**不做拒绝裁决**——否则 write/edit
// 工具在会话知道的写入口之前就被基线拒绝挡住了，预设覆盖也就无从生效。拒绝落在真正读内容的方法
// （按所有来源的并集）与会话知道的写入口（按会话预设的合成规则）。
export class ConfigurableFileSystem extends LocalFileSystem {
  static inject = ["sandboxPolicy"];

  private readonly defaultMode: SandboxMode;

  constructor(
    ctx: Context,
    config: ResolvedConfig,
    private readonly rules: RuleRuntime,
  ) {
    super(ctx, upstreamConfigOf(config));
    this.defaultMode = ctx.sandboxPolicy.defaultMode;
  }

  override get sandboxMode(): SandboxMode {
    return this.defaultMode;
  }

  override async resolve(
    path: string,
    opts?: { cwd?: string; signal?: AbortSignal },
  ): Promise<FsTarget> {
    // 只解析；拒绝由内容读取（没有会话，取并集）与写入口（有会话，按预设）各自裁决。
    return super.resolve(path, opts);
  }

  override async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    this.assertReadable(target);
    return super.readText(target, signal);
  }

  override async streamText(
    target: FsTarget,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<string>> {
    this.assertReadable(target);
    return super.streamText(target, signal);
  }

  override async readBytes(
    target: FsTarget,
    signal: AbortSignal | undefined,
    maxBytes: number,
  ): Promise<Uint8Array> {
    this.assertReadable(target);
    return super.readBytes(target, signal, maxBytes);
  }

  override async readByteRange(
    target: FsTarget,
    range: { offset: number; length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    this.assertReadable(target);
    return super.readByteRange(target, range, signal);
  }

  override async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    this.assertReadable(target);
    return super.listDir(target, signal);
  }

  override async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteOutcome> {
    return super.writeText(
      await this.checkedTarget(target, sandboxPolicy),
      content,
      expected,
      signal,
    );
  }

  override async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    return super.editText(await this.checkedTarget(target, sandboxPolicy), edit, expected, signal);
  }

  // 读入口（没有会话）的规则：所有来源的拒绝并集。
  private assertReadable(target: FsTarget): void {
    const rules = this.rules.readRulesFor(this.ctx.sandboxPolicy.resolve().workspaceRoot);
    if (isDenied(rules, target.targetKey)) {
      throw new FsError(
        `cannot access "${target.displayPath}": file access denied by the configured "--" rules`,
        "FS_SANDBOX_DENIED",
      );
    }
  }

  private assertNotDenied(
    rules: CompiledRules,
    canonicalTarget: string,
    displayPath: string,
  ): void {
    if (!isDenied(rules, canonicalTarget)) return;
    throw new FsError(
      `cannot access "${displayPath}": file access denied by the configured "--" rules`,
      "FS_SANDBOX_DENIED",
    );
  }

  private assertWritable(rules: CompiledRules, canonicalTarget: string, displayPath: string): void {
    this.assertNotDenied(rules, canonicalTarget, displayPath);
    if (!isReadOnly(rules, canonicalTarget)) return;
    throw new FsError(
      `cannot write "${displayPath}": path is read-only by the configured "r-" rule`,
      "FS_SANDBOX_DENIED",
    );
  }

  private async checkedTarget(
    target: FsTarget,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsTarget> {
    const policy = sandboxPolicy ?? this.ctx.sandboxPolicy.resolve();
    // 写入口按**这个会话当前预设**的合成规则（基线 + 该预设的追加）；会话缺席（agentless）吃基线。
    const preset = currentPresetOf(this.ctx, policy.sessionId);
    const rules = this.rules.rulesFor(policy.workspaceRoot, preset);
    this.assertWritable(rules, target.targetKey, target.displayPath);
    const { mode } = policy;
    if (mode === "danger-full-access") return target;
    if (mode === "read-only") {
      throw new FsError(
        `cannot write "${target.displayPath}": file access denied under read-only mode`,
        "FS_SANDBOX_DENIED",
      );
    }
    const fresh = await super.resolve(target.displayPath);
    this.assertWritable(rules, fresh.targetKey, fresh.displayPath);
    for (const root of writableRootsWith(rules, policy)) {
      if (await isPathUnder(fresh.targetKey, root)) return fresh;
    }
    throw new FsError(
      `cannot write "${target.displayPath}": file access denied under workspace-write mode`,
      "FS_SANDBOX_DENIED",
    );
  }
}

export default ConfigurableFileSystem;
