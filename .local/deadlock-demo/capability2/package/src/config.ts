import type { Volatile } from "@deepseek-ai/cosmokit";
import z from "@deepseek-ai/schemastery";
import type { Config as UpstreamFsConfig } from "@deepseek-ai/dsh-fs-local";
import type { Config as UpstreamSandboxConfig } from "@deepseek-ai/dsh-sandbox-local";

/** One permission preset's additional sandbox configuration. */
export interface PresetConfig {
  /**
   * Additional `access` entries for sessions currently on this preset. They are **added after** the top-level
   * `access` baseline, so a preset can tighten or widen its own fence but can never relax the deployment baseline.
   */
  access?: string | string[];
  /**
   * Run this preset's confined subprocesses in the caller's (host) PID namespace, overriding the top-level
   * `hostPid` for this preset. Unset means "inherit the deployment default". bwrap only; this is an isolation
   * opt-out: sandboxed commands can then see and signal same-UID host processes, including DSH itself.
   */
  hostPid?: boolean;
}

/** The same entry after resolution: volatile snapshots make the array read-only. */
export interface ResolvedPresetConfig {
  access?: string | readonly string[];
  hostPid?: boolean;
}

export interface Config extends UpstreamSandboxConfig, UpstreamFsConfig {
  access?: string | string[];
  presets?: Record<string, PresetConfig>;
  /**
   * Deployment default for the PID namespace: `true` keeps bwrap subprocesses in the caller's (host) PID
   * namespace. A preset's own `hostPid` overrides it. Defaults to false (private PID namespace).
   */
  hostPid?: boolean;
}

// schema 解析之后的形状：`access` 是 volatile 稳定引用（读它要过 `.get()`）；其余字段也是 volatile，
// 但 schema 上标了 `disabled()`，页面把它们画成**只读**的装配事实。所以给上游基类的那份配置是
// **解包后的值**（`upstreamConfigOf`）——基类读的是值，不是引用。
export interface ResolvedConfig extends Omit<
  Config,
  | "access"
  | "presets"
  | "hostPid"
  | "runnerCommand"
  | "runnerFailureSignatures"
  | "probeTimeoutMs"
  | "cwd"
  | "diffBasisMaxBytes"
> {
  readonly access: Volatile<string | string[]>;
  readonly presets: Volatile<Record<string, ResolvedPresetConfig>>;
  readonly hostPid: Volatile<boolean>;
  readonly runnerCommand: Volatile<readonly string[]>;
  readonly runnerFailureSignatures: Volatile<readonly string[]>;
  readonly probeTimeoutMs: Volatile<number>;
  readonly cwd: Volatile<string>;
  readonly diffBasisMaxBytes: Volatile<number>;
}

// 本地化说明：`description()` 的类型签名只声明 `string`，而 meta 本身接受 `Dict<string>`
// （`vendor/schemastery/src/index.ts` 的 `mergeDesc` 就是按字典合并的），所以这里只做一次类型放行。
const localized = (text: { zh: string; en: string }): string => text as unknown as string;

export const Config: z<Config, ResolvedConfig> = z.object({
  access: z
    .union([z.array(z.string()), z.string()])
    .default([])
    .description(
      localized({
        zh:
          "额外可写根、拒绝项与设备绑定，一行一条：`rw <路径>` 追加可写根，`r- <路径>` 只读，`dev <路径>` 绑定设备，`-- <路径>` 拒绝；" +
          "路径可用环境变量模板与 glob（`rw` 项必须是具体路径）。改它当场生效（沙箱规则每次按当前值重算），不用重挂这一行。",
        en:
          "Extra writable roots, refusals and device binds, one entry per line: `rw <path>` grants a writable root, " +
          "`r- <path>` makes it read-only, `dev <path>` binds a device, `-- <path>` denies it; env templates and globs work " +
          "(`rw` entries must name a concrete path). " +
          "Edits take effect on the next rule compile without remounting the row.",
      }),
    )
    .volatile(),
  presets: z
    .dict(
      z.object({
        access: z.union([z.array(z.string()), z.string()]).description(
          localized({
            zh: "这个预设自己的规则（与顶层 `access` 同语法）。同一个路径/模式会覆盖基线里的同名条目（可放开也可收紧）；没提到的条目照旧继承。",
            en: "This preset's own rules (same syntax as the top-level `access`). An entry overrides the baseline entry with the same path/pattern (loosen or tighten); unmentioned baseline entries stay inherited.",
          }),
        ),
        hostPid: z.boolean().description(
          localized({
            zh:
              "覆盖顶层 `hostPid`：`true` 让这个预设的 bwrap 子进程留在调用方的 PID namespace 里，" +
              "`false` 强制回私有 PID namespace；不写就继承顶层默认。开启后 `systemctl --user`、`niri` 等" +
              "按宿主 PID 认人的工具才能用；代价是沙箱里的命令能看见、并能给同 UID 的宿主进程（包括 DSH 自己）发信号。",
            en:
              "Overrides the top-level `hostPid`: `true` keeps this preset's bwrap subprocesses in the caller's " +
              "(host) PID namespace, `false` forces a private one; unset inherits the deployment default. When on, " +
              "tools that identify peers by host PID — `systemctl --user`, `niri` — work; the cost is that " +
              "sandboxed commands can see, and signal, same-UID host processes (including DSH itself).",
          }),
        ),
      }),
    )
    .default({})
    .volatile()
    .description(
      localized({
        zh:
          "按权限预设的规则，键是 `/permission <名>` 里的预设名（例如 `my-custom-preset`）。" +
          "顶层 `access` 是部署基线、每个预设都吃；这里写的条目只对当前会话选中的那个预设生效，**同一个路径/模式的" +
          "条目覆盖基线里的同名条目**（可放开也可收紧），其余基线照旧继承。子代理沿父会话继承预设。" +
          "`hostPid` 覆盖顶层的同名默认值；不写就继承。" +
          "改名 / 改值当场生效，不用重挂这一行；改预设表本身（`/permission` 认识哪些名字）" +
          "归上游 `permission-presets` 那一行的 `presets`。",
        en:
          "Rules per permission preset, keyed by the name used with `/permission <name>` (for example " +
          "`my-custom-preset`). The top-level `access` is the deployment baseline every preset eats; entries here apply " +
          "only while a session is on that preset, and an entry with the same path/pattern overrides the baseline entry " +
          "(loosen or tighten); the rest of the baseline stays inherited. Subagents inherit the parent session's preset. " +
          "`hostPid` overrides the top-level default; unset inherits it. " +
          "Edits take effect on the next rule compile without remounting; which names `/permission` knows stays owned by " +
          "the upstream `permission-presets` row config.",
      }),
    ),
  hostPid: z
    .boolean()
    .default(false)
    .description(
      localized({
        zh:
          "部署默认的 PID namespace：`true` 让 bwrap 子进程留在调用方（宿主）的 PID namespace 里，" +
          "`false`（默认）创建私有 PID namespace。预设自己的 `hostPid` 覆盖它。开启后 `systemctl --user`、" +
          "`niri` 等按宿主 PID 认人的工具才能用；代价是沙箱能看见、并能给同 UID 的宿主进程（包括 DSH 自己）" +
          "发信号。只影响 bwrap，别的 runner 本来就没有这层隔离。改值当场生效。",
        en:
          "Deployment PID namespace default: `true` keeps bwrap subprocesses in the caller's (host) PID namespace, " +
          "`false` (default) creates a private one. A preset's own `hostPid` overrides it. When on, tools that " +
          "identify peers by host PID — `systemctl --user`, `niri` — work; the cost is that the sandbox can see, " +
          "and signal, same-UID host processes (including DSH itself). bwrap only; other runners never created a " +
          "private PID namespace. Edits apply immediately.",
      }),
    )
    .volatile(),
  runnerCommand: z
    .array(z.string())
    .default([])
    .disabled()
    .description(
      localized({
        zh: "沙箱 runner 的启动命令；空数组表示按平台自带的链去选。改它要重挂这一行。",
        en: "Runner command for confined subprocesses; an empty array picks the platform chain. Edits apply on remount.",
      }),
    )
    .volatile(),
  runnerFailureSignatures: z
    .array(z.string())
    .default([])
    .disabled()
    .description(
      localized({
        zh: "runner 命令「用不了」的判定片段，与 `runnerCommand` 成对出现。",
        en: "Fragments that mark the runner command unusable; declared together with `runnerCommand`.",
      }),
    )
    .volatile(),
  probeTimeoutMs: z
    .natural()
    .default(5_000)
    .disabled()
    .description(
      localized({
        zh: "探测 runner 可用性的超时（毫秒）。",
        en: "Timeout in ms for probing whether the runner works.",
      }),
    )
    .volatile(),
  cwd: z
    .string()
    .default(process.cwd())
    .disabled()
    .description(
      localized({
        zh: "相对路径的基准目录；默认是启动这个进程时的工作目录。",
        en: "Base directory for relative paths; defaults to the process working directory.",
      }),
    )
    .volatile(),
  diffBasisMaxBytes: z
    .number()
    .default(10 * 1024 * 1024)
    .disabled()
    .description(
      localized({
        zh: "覆盖写差异的单侧字节上限（默认 10 MiB）。",
        en: "Per-side byte cap for overwrite diffs (10 MiB by default).",
      }),
    )
    .volatile(),
});

// 交给上游基类的配置：装配事实取当前值——基类在构造时读一次这些字段并做装配期校验，所以它们要的是值；
// 设置页改它们走「写盘 → Loader 重挂这一行 → 重新解析」。返回上游两个基类认的普通配置对象。
export function upstreamConfigOf(config: ResolvedConfig): UpstreamSandboxConfig & UpstreamFsConfig {
  return {
    runnerCommand: [...config.runnerCommand.get()],
    runnerFailureSignatures: [...config.runnerFailureSignatures.get()],
    probeTimeoutMs: config.probeTimeoutMs.get(),
    cwd: config.cwd.get(),
    diffBasisMaxBytes: config.diffBasisMaxBytes.get(),
  };
}
