# @morlay/dsh-sandbox-local

可配置沙箱与审批的**运行时策略面** bundle：替换官方 `ctx.sandbox`（进程沙箱）与 `ctx.fs`（文件系统围栏），在官方
语义之上叠加 `access` 规则，并接管模型看到的运行时快照（`sandbox:policy` / `approval:policy`）。

## 用法

`access` 的两种写法等价（数组每项一条，或多行文本每行一条；空行忽略）：

```yaml
- id: sandbox-local
  config:
    access:
      - "rw {{ env.XDG_CACHE_HOME }}"
      - "r- {{ env.XDG_CONFIG_HOME }}"
      - "dev /dev/dri"
      - "dev /dev/snd"
      - "-- mise.*.toml"
      - "-- **/*.pem"
```

**按权限预设的规则**：顶层 `access` 是部署基线（每个预设都吃），`presets.<预设名>.access` 只对
`/permission <预设名>` 选中的会话生效。**同一个路径/模式（rule key）被预设重新声明时覆盖基线里的同名条目**
——四类前缀算同一个 key，所以预设可以放开基线的 `--` / `r-`，也可以收紧基线的 `rw`；没被提到的条目照旧继承。
子代理沿会话的 `parentSession` 继承父会话的预设（不经代理的默认预设，避免父会话的收紧在子代理上失效）。
预设名与选择归上游 `permission-presets` 那一行——它的 `presets` 表里有的名字，`/permission` 才认识（自定义名同样成立）：

```yaml
# patch 的 config 是整键替换（不是深合并）：要保留基线那三档，得在这里一并写出来。
- id: permission
  name: '@deepseek-ai/dsh-permission-presets'
  config:
    presets:
      read-only: { sandbox: read-only, approval: ask }
      workspace-write: { sandbox: workspace-write, approval: ask }
      danger-full-access: { sandbox: danger-full-access, approval: never }
      my-custom-preset: { sandbox: workspace-write, approval: ask, name: "我的预设" }
- id: sandbox-local
  config:
    access: ["-- **/*.pem", "-- /srv/models"]
    presets:
      my-custom-preset:
        access:
          - "rw /srv/models"                      # 覆盖基线的 --，只对这个预设生效
          - "rw {{ env.HOME }}/.cache/huggingface"
          - "dev /dev/nvidia0"
```

有会话的入口（子进程、`write` / `edit`）按该会话（或其父会话）当前预设取规则；读入口（`read` / `ls` /
`grep` 的内容读取）没有会话可判，仍取所有来源的拒绝并集——覆盖只对有会话的入口生效，读入口宁可多拒
（见[债务 读入口无法按权限预设精确判定](./.agents/debts/20261113-读入口无法按权限预设精确判定.md)）。
覆盖只按 rule key 命中：具体 `rw` 不能放开 glob 基线（`rw` 必须是具体路径），要放开 glob 只能改基线。

规则语法、命中优先级、平台表达能力、七个字段、两层规则与两条运行时快照的接管方式见
[设计 可配置沙箱的规则面与平台降级](./.agents/designs/20260929-可配置沙箱的规则面与平台降级.md)。

## 共享宿主 PID namespace（`hostPid`）

bwrap 默认给每个子进程一个新的 PID namespace。顶层 `hostPid: true` 是部署默认，让所有 bwrap 子进程留在
**调用方（宿主）** 的 PID namespace 里（去掉上游 `bwrapProfileArgs` 硬编码的 `--unshare-pid`）；
`presets.<预设名>.hostPid` 按预设覆盖它——`false` 可以在某个预设上收紧回私有 namespace：

```yaml
- id: sandbox-local
  config:
    hostPid: true                 # 部署默认：共享宿主 PID namespace（默认 false）
    access: ["-- **/*.pem"]
    presets:
      my-custom-preset:
        hostPid: false            # 这个预设仍用私有 PID namespace
      host-tools:
        access: ["rw /srv/models"]
        # 不写 hostPid → 继承顶层 true
```

开启后 `systemctl --user`、`niri` 等按宿主 PID 认人的工具才能从沙箱里用。代价是一次**隔离 opt-out**：
沙箱里的命令能看见、并能给同 UID 的宿主进程（包括 DSH 自己）发信号；文件规则不变。默认关闭，只影响 bwrap；
runner 用 `--unshare-all` / `--pidns` 时执行会 fail loud，而不是静默保留私有（或别的）namespace。决策与取舍见
[ADR 共享宿主 PID 命名空间](./.agents/adrs/20261114-共享宿主PID命名空间.md)。

## 装配

行数据在本包的 `./rows` 出口（禁官方 `sandbox` / `fs-sandbox` 两行 + 插入本包一行）；采用它的部署 bundle 是
[`@morlay/sandbox-profile`](../../bundles/sandbox-profile/README.md)——它渲染出这份 patch，并在同一份 patch 里按 id
给 `sandbox-local` 的 `access` 值。部署侧只需把那个 bundle 列进 `dsh.profile.bundles`。
