# @morlay/sandbox-profile

[![NPM Version](https://img.shields.io/npm/v/%2540morlay%252Fsandbox-profile)](https://www.npmjs.com/package/@morlay/sandbox-profile)
[![NPM Downloads](https://img.shields.io/npm/dw/%40morlay%2Fsandbox-profile)](https://www.npmjs.com/package/@morlay/sandbox-profile)
[![NPM Downloads (18 months)](https://img.shields.io/npm/d18m/%2540morlay%252Fsandbox-profile)](https://www.npmjs.com/package/@morlay/sandbox-profile)

可配置沙箱与审批的运行时策略面：禁官方 `sandbox` / `fs-sandbox` 两行、插入替换行，并在**同一个 bundle 里**给出访问
规则的值。替换行同时接管模型看到的运行时快照（`sandbox:policy` / `approval:policy`）。

| 装什么                          | 数据从哪来                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------- |
| 禁官方两行 + 插 `sandbox-local` | [`@morlay/dsh-sandbox-local/rows`](../../sandbox/dsh-sandbox-local/src/rows.ts) |
| `sandbox-local` 的 `access` 基线值 | 本包的 `tsdown.config.ts`                                                    |

按权限预设的规则（`sandbox-local.presets`，同名 rule key 覆盖基线、其余继承）归**部署配置**（profile 的
`cordis.patch.yml`），本 bundle 不给值：
预设名与选择由上游 `permission-presets` 行（id 是 `permission`，基线三档由上游 base 声明）的 `presets` 表决定，
bundle 枚举一份只会与那里漂移。patch 的 `config` 是整键替换，加自定义预设时要把基线三档一起写出来；两层规则的
语义见[能力包的 README](../../sandbox/dsh-sandbox-local/README.md)。

基础面（`@morlay/dsh-client-ui-primitives`）随用到它的 client 行内联，本包不插这一行。

行的语义（`rw` / `r-` / `--`）与两条运行时快照的接管在[能力包的 README](../../sandbox/dsh-sandbox-local/README.md)。

**插件页不挂长文**：`locale/*.json` 的 `meta.detail` 指向空文件 [`docs/detail.md`](./docs/detail.md)，所以 bundle 详情页的"详细介绍"区是空的；本 README 仍是包门面。
