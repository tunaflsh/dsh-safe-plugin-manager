import type { Context } from "@deepseek-ai/cordis";
import type { ResolvedConfig } from "./config.ts";
import { ConfigurableFileSystem } from "./fs.ts";
import { installRuntimeContexts } from "./policy.ts";
import { AccessCatalog, RuleRuntime, sessionRuleSourceOf } from "./presets.ts";
import type { RuleSource } from "./rules.ts";
import { ConfigurableSandboxProvider } from "./sandbox.ts";

export { Config } from "./config.ts";
export type { PresetConfig, ResolvedConfig } from "./config.ts";

export const name = "sandbox-local";

export const inject = ["sandboxPolicy"];

function warnAboutDegradedRules(ctx: Context, sources: readonly RuleSource[]): void {
  const grants = sources.some((source) => source.allowWrite.length > 0);
  const readOnly = sources.some((source) => source.readOnly.length > 0);
  const denials = sources.some((source) => source.deny.length > 0);
  if (!grants && !readOnly && !denials) return;
  if (process.platform === "darwin") return;
  if (readOnly || denials) {
    ctx.logger.warn(
      `sandbox-local: "r-" / "--" entries cannot be fully enforced for confined subprocesses on ${process.platform} ` +
        '(Seatbelt enforces both; bwrap binds the path read-only, so "--" degrades to write-only; ' +
        "Landlock and the Windows ACL runner cannot express a subpath rule at all) " +
        "— tools that read through ctx.fs stay covered",
    );
  }
  if (grants && process.platform === "win32") {
    ctx.logger.warn(
      'sandbox-local: "rw" entries cannot be granted to confined subprocesses on win32; ' +
        "ctx.fs covers the extra roots, the Windows ACL runner does not",
    );
  }
}

export function apply(ctx: Context, config: ResolvedConfig): void {
  // 两层规则：顶层 `access` 是部署基线（每个预设都吃），`presets.<名>.access` 按同名 rule key 覆盖基线、其余继承。
  // 当前预设从 `ctx.permissionPresets.current(session)` 读——`/permission <名>` 选中的那个，自定义名同样成立；
  // 子代理沿 `parentSession` 继承父会话的预设（见 presets.ts）。
  const catalog = new AccessCatalog(() => ({
    access: config.access.get(),
    presets: config.presets.get(),
  }));
  const runtime = new RuleRuntime(catalog);
  warnAboutDegradedRules(ctx, catalog.sources());
  new ConfigurableSandboxProvider(ctx, config, runtime);
  new ConfigurableFileSystem(ctx, config, runtime);
  // 替换了 ctx.sandbox / ctx.fs，`sandbox:policy` 那段运行时文本也要跟着换，`approval:policy` 换成中文
  // （见 policy.ts）。文本按会话的当前预设取规则；读入口的共同拒绝也如实写进去。
  installRuntimeContexts(
    ctx,
    sessionRuleSourceOf(ctx, catalog),
    (session) => ctx.sandboxPolicy.resolve({ session }),
    () => catalog.readSource().deny,
  );
}
