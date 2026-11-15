// 本包在配置页上的字段文案（命名空间 `settings.sandbox-local`）。

export const zh = {
  access: "额外可写根与拒绝项",
  accessHint:
    "一行一条：`rw <路径>` 追加可写根，`r- <路径>` 只读，`-- <路径>` 拒绝；支持环境变量模板与 glob（`rw` 项必须是具体路径）。改完当场生效。",
  presets: "按权限预设的配置",
  presetsHint:
    "键是 `/permission <名>` 里的预设名（例如 `my-custom-preset`）。顶层 `access` 是部署基线；这里同一个路径/模式的条目会覆盖基线里的同名条目（可放开也可收紧），其余基线照旧继承。每个预设还可写 `hostPid` 覆盖顶层默认。子代理继承父会话的预设。",
  hostPid: "共享宿主 PID namespace",
  hostPidHint:
    "部署默认：打开后所有 bwrap 子进程留在调用方（宿主）的 PID namespace 里；预设自己的 `hostPid` 可以覆盖。`systemctl --user` 等按宿主 PID 认人的工具才能用；代价是沙箱能看见并给同 UID 的宿主进程发信号。默认关闭。",
  presetHostPid: "覆盖宿主 PID namespace",
  presetHostPidHint:
    "这个预设自己的 PID namespace 取值：`true` 共享宿主、`false` 强制私有；不写就继承顶层 `hostPid`。",
} as const;

export const en: Record<keyof typeof zh, string> = {
  access: "Extra writable roots and refusals",
  accessHint:
    "One entry per line: `rw <path>` grants a writable root, `r- <path>` makes it read-only, `-- <path>` denies it; env templates and globs work (`rw` entries must name a concrete path). Edits apply immediately.",
  presets: "Per-preset settings",
  presetsHint:
    "Keyed by the `/permission <name>` preset name (for example `my-custom-preset`). The top-level `access` is the deployment baseline; an entry here with the same path/pattern overrides the baseline entry (loosen or tighten), and the rest stays inherited. A preset may also set `hostPid` to override the deployment default. Subagents inherit the parent session's preset.",
  hostPid: "Share the host PID namespace",
  hostPidHint:
    "Deployment default: keep every bwrap subprocess in the caller's (host) PID namespace. A preset's own `hostPid` overrides it. Tools that identify peers by host PID, such as `systemctl --user`, start working; the cost is that the sandbox can see and signal same-UID host processes. Off by default.",
  presetHostPid: "Override the PID namespace",
  presetHostPidHint:
    "This preset's own PID-namespace value: `true` shares the host namespace, `false` forces a private one; unset inherits the top-level `hostPid`.",
};

export type SandboxFieldLocaleKey = keyof typeof zh;
