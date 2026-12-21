# dsh-ptc-optimizer

[English](README.md)

一个面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的社区插件。当 PTC（编程式工具调用）的工具调用或 `run_code` 程序以可识别的方式失败时，它至多补一条诊断：一个紧凑标记，加上对失败原因和下一步尝试的简短说明。默认路径在执行前不改动任何东西，也不发起重试，失败保持失败。本插件不随 DSH 一起分发。

## 环境要求

- DSH `0.3.0-rc.1` 及以上、`0.4.0` 以下，按 `0.3.0-rc.4` 的 API 编写。组合包在 `engines.dsh` 中声明 `^0.3.0-rc.1`，DSH 在安装和加载时都会检查这个范围。
- Node.js `^24.22.3 || >=26.13.1`（与 DSH 自身的要求一致）。插件没有运行时依赖，也没有构建步骤或安装脚本。

## 安装

### 在 DSH 中安装

1. 打开侧栏的**插件**页。
2. 选择**添加插件**，或从旁边的菜单选择**安装第三方插件**。
3. 在来源中填入 `github:python-rust/dsh-ptc-optimizer` 并确认。需要固定版本时在末尾加上 `#<commit>`，例如 `github:python-rust/dsh-ptc-optimizer#<40 位提交哈希>`。
4. 安装完成后选择**立即启用**，或在组合包页面打开 **PTC 调用优化器** 的开关。

### 用 CLI 安装

安装到启动 DSH 时使用的 profile 中：

```sh
dsh plugin --profile <profile> add github:python-rust/dsh-ptc-optimizer
```

也可以从本地检出安装：

```sh
git clone https://github.com/python-rust/dsh-ptc-optimizer
dsh plugin --profile <profile> add ./dsh-ptc-optimizer
```

DSH 不为从 Git 安装的组合包提供注册表式的版本更新；要升级就安装更新的提交。

## 功能

启用后，插件通过 DSH 的工具钩子工作，不新增工具、面板或命令，不发起网络请求，也不发送遥测。默认只在调用结束后工作：成功的调用保持原样，失败的结果可能补上一条诊断。失败本身会保留，DSH 原有的沙箱、审批、阻断、替换和脱敏处理也继续生效。

| 类别 | 诊断内容 |
| --- | --- |
| `arguments` | 参数校验失败和工具参数上限。报告缺失或未声明的顶层字段、类型冲突，或超出工具上限的查询列表；当完整 schema 校验器接受顶层数值或布尔字段的无损转换时，诊断记为 `candidate`。根 schema 复杂时整项放弃，包括建议。 |
| `syntax` | 在 TypeScript 运行时上未能解析的 `run_code` 程序。指出报告的位置；开启 `syntaxRepair` 时还可给出经整段程序重新解析证明的候选写法。在 TypeScript 运行时且程序格式受支持时，失败的调用会重新解析原程序，而不依据错误文本判断，所以合法程序因其他原因（例如 `JSON.parse`）失败时不会得到语法诊断。运行时语言未知，或程序格式缺失或不受支持时，仅对明确的语法错误信号（例如 `code run failed (syntax error)`、`ERR_INVALID_TYPESCRIPT_SYNTAX`）给出通用建议，不给出位置或候选；其他具名语言不产生语法诊断。超过 256 KiB（UTF-8 字节）的程序不会交给语法解析；纯文本提示仍可运行。程序不会被改写。 |
| `path` | 不存在的读取或搜索路径、指向目录的读取路径、越过文件末尾的读取偏移，以及缺失的工作目录；工作区根目录可靠时尽量列出附近的条目。路径不会被改写。 |
| `anchor` | 与文件不匹配或匹配到多处的编辑 `old_string`，指出锚点与文件开始分歧的位置。不会改写任何内容。 |
| `runtime` | 保留环境的恢复和运行时状态，包括显式恢复成功时附带的 `recovered` 标记。 |
| `usage` | PTC 用法失败，例如无法放宽当前模式的升权参数、缺少可无损序列化参数的绑定调用、被拒绝的 patch 块、被 `read` 截断的 JSON、MCP 结果的外层结构、正则语法，以及被遮蔽的 `tools` 绑定。 |

每条诊断都带固定形式的标记：

```
[ptc-diag v1 <category>/<action>] <message>
```

渲染后的诊断是单行文本，消息本身为英文。示例：

```
[ptc-diag v1 arguments/suggested] missing required field `file_path`; suggestion only, arguments were not changed
[ptc-diag v1 arguments/candidate] shadow candidate (validated, not executed): convert `limit` to an integer
[ptc-diag v1 runtime/suggested] The retained environment was released before this failed call, so its environment variables were reset and earlier program state is gone.
```

动作说明这条诊断是什么：

- `suggested`：给下一次尝试的建议，没有应用任何改动。
- `candidate`：通过了完整 schema 校验或整段程序重新解析的影子候选，只用于 `arguments` 和 `syntax` 类别；并未执行，只指出调用方可以做的改动。
- `recovered`：显式开启的运行时设置真正释放了保留环境、重试了一次调用，且重试后的调用返回的是成功的工具结果。之前程序保留的变量和资源已被清除。它报告的是运行时恢复，不代表业务目标已经达成。重试的 promise 被拒绝时不会记录恢复；重试后仍然失败的调用会得到自己的失败诊断（或 `runtime/suggested` 的释放说明），不会标为 `recovered`。

每个类别都可以用 `suggested`；`candidate` 只用于 `arguments` 和 `syntax`，`recovered` 只用于 `runtime`。标记只包含格式版本、类别和动作，绝不携带原始参数、程序文本或文件内容。没有标记的失败不算作已帮助，标记计数也只是代理指标，不代表成功率。

没有适用的诊断时，失败结果原样返回。成功的调用不会补诊断，只有在运行时兼容设置真正释放了保留环境、重试一次且重试后的工具结果为成功时，才附带 `recovered` 标记。

## 配置

插件没有独立的配置页。在 profile 的 patch 文件（通常是 `$DSH_HOME/profiles/<profile>/cordis.patch.yml`）里覆盖 `ptc-optimizer` 行：

```yaml
- id: ptc-optimizer
  config:
    tools: [bash, write, edit, run_code]
    argRepair: true
    syntaxCheck: true
    syntaxRepair: true
```

| 键 | 类型 | 默认值 | 含义 |
| --- | --- | --- | --- |
| `tools` | `string[]` | `["bash", "pwsh", "write", "edit", "run_code"]` | 哪些工具的升权失败会得到建议；空数组关闭这项建议。 |
| `argRepair` | `boolean` | `true` | 分析失败的参数、路径和锚点并给出诊断；不改写参数、路径或锚点。 |
| `syntaxCheck` | `boolean` | `true` | 语法失败后解析 `run_code` 程序并报告位置；不做预检解析，也不改写。 |
| `syntaxRepair` | `boolean` | `true` | 配合 `syntaxCheck`，补上经重新解析证明的候选写法；标为 `candidate`，从不应用。 |
| `ptcNoArgs` | `boolean` | `false` | 显式兼容：为 `scoped-repl` 运行时注册一次 DSH 的环境初始化器，只覆盖每个环境的第一个程序。 |
| `unboundedInteractive` | `boolean` | `false` | 显式兼容：当程序第一条顶层语句通过请求绑定的命名空间（通常为 `tools`）直接等待已配置的交互工具、`run_code` 未指定 `timeoutMs` 且 DSH 给出可靠上限时，把该次预算提高到 `min(runtime.timeout.maxMs, 600000)` 毫秒。 |
| `recoverEnvironment` | `boolean` | `false` | 显式兼容：在根 `run_code` 调度中，执行前的策略冲突以精确冲突拒绝后释放保留环境，并重试一次。 |
| `interactiveTools` | `string[]` | `["ask_user_question", "wait_agent", "trellis_wait"]` | `unboundedInteractive` 视为交互式工具的名单，只认直接调用。 |
| `blockingFields` | `string[]` | `["timeoutMs", "wait"]` | 为配置兼容保留可解析；不再影响超时或等待。 |
| `approvalFields` | `string[]` | `["sandbox_permissions"]` | 为配置兼容保留可解析；不再影响超时或等待。 |

## 从旧版本升级

旧版本会在调用执行前改写调用。默认情况下，此版本只诊断失败：执行前钩子和自动改写已从默认路径移除，下文列出的可选兼容开关只覆盖各自明确说明的有限运行时场景。

- 旧版的自动摘除升权参数、逐程序注入的绑定 prelude、位置参数映射、`text` → `content` 别名、类型转换、截断、推导 `description`、跨调用学习上限，以及锚点、路径、搜索和读取窗口改写、语法改写、无界截止时间放宽（由下文所述有界的 `unboundedInteractive` 兼容替代）和 `wait_agent` 延长都已移除。原本会被改写的失败现在保持失败，适用时附带一条诊断。默认情况下，插件不再写 `exec.arguments`、程序、工具定义、权限或超时。开启显式兼容开关后，仍可能如下文所述进行有界预算提升或运行时环境变更。
- 配置键名、类型和类型检查保持不变。`argRepair`、`syntaxCheck` 和 `syntaxRepair` 默认仍为 `true`，但现在只控制分析。`tools` 现在控制升权建议。
- `ptcNoArgs` 现在的默认值是 `false`。旧的 `true` 只启用每个运行时一次的 `scoped-repl` 环境初始化器；不再向每个程序注入 prelude，因此环境里第一个程序之后的绑定调用不会被归一化。
- `unboundedInteractive` 现在的默认值是 `false`。旧的 `true` 只启用上面所述的有限预算提升，不再按字段名猜测并放宽截止时间，绝不设为 `null`，不修改 `wait_agent` 定义，没有可靠宿主上限时不做任何改动。
- `recoverEnvironment` 是新增项，默认 `false`。设为 `true` 可保留旧版的执行前环境恢复：只匹配精确的策略冲突拒绝，成功释放后重试一次。DSH 0.3 的 provider 通常自行重建环境而不再拒绝，因此这个开关主要面向仍会拒绝的 provider。
- 开发用扫描器为只读：既不读取也不写入 `tools/ptc-error-baseline.json`，旧 `--init` 只打印迁移信息，不写基线。

## 行为与限制

- 默认不自动修复、不重试。默认情况下，调用、程序、权限和超时保持发送时的样子，失败保持失败。开启 `unboundedInteractive` 后，可按下文所述提高程序的有效预算，但不会改写显式 `timeoutMs`；这是唯一的超时变化。唯一的重试是开启 `recoverEnvironment: true` 并匹配到释放后的那一次环境重试。
- 每次失败至多一条诊断。带有 `meta` 的失败结果保持原样，因为把它改成阻断决定会丢失宿主的元数据。下游监听器已经阻断或替换失败内容时，结果原样透传，已有标记也不会重复附加。未知失败和成功的调用保持不变。
- 结构化失败身份优先。审批、取消/中止、权限/拒绝、不可用/不支持、自动复核和宿主拒绝错误即使正文看起来像参数或路径失败，也会原样透传、不补诊断；同时命名校验的拒绝身份不算拒绝。没有结构化拒绝身份时，开头的取消/中止文本仍会抑制诊断，拒绝文本仍会抑制本地证据；`INVALID_ARGS` 码或 `invalid arguments:` 消息才可能进入参数诊断。
- 只有本地工具 `read`、`edit`、`grep`、`glob` 和 `bash` 失败，且 `argRepair` 开启、调用不是远程宿主调用（未设置 `exec.host`）时，才会考虑本地证据。远程宿主调用、无法识别的工具或失败形态，以及拒绝，会在检查根目录之前直接跳过本地证据。只使用调用本身提供的路径参数，绝不使用从错误文本中解析的路径；超出工作区根目录的路径（包括经过符号链接或 `..` 的）会被拒绝。目录证据最多采样 128 个原始条目，按名称排序后最多引用 10 个可见条目；只有 missing-read 失败且采样未截断时，才可能指出一个仅字母大小写不同的唯一常规文件。没有可靠根目录时，插件仅验证宿主报告的根目录是否为存在的绝对目录，不解析目标路径、也不列出目录，诊断保持通用。不会引用无关的文件内容。不向磁盘写入内容，也不记录真实日志。
- 兼容设置与诊断分开，默认全部关闭。开启任意一项时，插件还会注册一个只读的 `tools/execute` 观察器并安装对应的运行时 provider 包装；它不直接改写已提交参数，程序文本和工具定义也不变；显式开启的预算开关仍可通过其包装提高运行时有效预算。兼容层出错不影响诊断或原始调用。某个实例卸载或其运行时 provider 被替换后，该实例已退役的包装和观察器不再起作用；多个实例共享运行时且其中一个卸载时，存活实例会在下次根 `run_code` 调度前重新安装策略。
- 参数诊断保持保守，且只检查顶层。根 schema 必须是简单的对象根结构；复杂或无法识别的根 schema（例如 `$ref`、`anyOf`、`oneOf`、`allOf`、`nullable` 或 `patternProperties`）会被整项放弃，包括建议。只有从 DSH 安装中取得完整校验器，且原始参数校验失败、把顶层字段做无损转换（规范整数文本转 `number`/`integer`，或 "true"/"false" 转 `boolean`）后整份参数能通过校验时，`arguments` 诊断才是 `candidate`；没有该校验器时只给建议，不产生 `candidate`。在简单根结构内，未知字段结构、嵌套值和联合类型交给校验器，不做猜测；消息只写字段名和期望类型，不回显提供的值。
- `ptcNoArgs` 只覆盖 TypeScript 且运行时支持环境初始化器的 `scoped-repl` 程序，`function-body` 程序不在覆盖范围内。它在每个环境的第一个程序运行前执行一次，同一环境的后续程序不会获得它。初始化器的 disposer 会在插件卸载或运行时 provider 被替换时排空共享运行时状态，影响该运行时上的所有会话；排空失败时会在之后重试，期间宿主会阻止新的执行。
- `unboundedInteractive` 只认这样的程序：不超过 256 Ki 个 UTF-16 码元，且第一条顶层语句（允许前置空白或注释）恰好是 `await <namespace>.NAME(` 或 `const`/`let`/`var x = await <namespace>.NAME(`，其中请求把 `<namespace>`（通常为 `tools`）绑定为全局命名空间，并拥有已列入交互工具配置的自有函数 `NAME`。只对前 4096 个 UTF-16 码元做词法分析。别名、`return`、可选链、解构、后续语句、嵌套或条件中的调用，以及 `timeoutMs`、`wait`、`sandbox_permissions` 等字段键都不算。只有根 `run_code` 调度的第一次解析可能命中，且必须经过受跟踪的运行时 provider、使用该调度自己的程序，并且不能把其他 agent 写成 state owner；不匹配的解析不会消耗这次机会。显式 `timeoutMs`（包括 `null`）始终优先，即使解析请求漏掉了它。当 `runtime.timeout.maxMs` 是可靠的正有限宿主上限、调用未设置 `timeoutMs`，且解析出的预算低于该上限时，预算提高到 `min(runtime.timeout.maxMs, 600000)` 毫秒；没有可靠上限或当前预算已达到或超过上限时不改动预算。`approvalFields` 和 `blockingFields` 不会延长等待。
- `recoverEnvironment` 只匹配活跃的根 `run_code` 调度中执行前的精确 `PTC_RUNTIME_CONFLICT` 策略冲突，需要运行未被取消、运行规格由该调度解析且其 program 等于本次调用代码、state owner 是调用方 agent，且 provider 保留状态并能释放。释放失败时保留原错误，释放期间取消则不重试。只有在释放和重试都发生、重试的 promise 未被拒绝且工具结果为成功时，才会出现 `recovered` 标记。重试的 promise 被拒绝时不会记录恢复。重试后仍然失败的调用绝不会标为 `recovered`：它只保留一条标记，在建议或候选消息后追加 ` Environment released; variables lost.`；没有匹配到诊断时则给出 `runtime/suggested` 的释放说明。该标记报告的是运行时恢复，不代表业务目标已经达成。
- `wait_agent` 保留官方超时和行为；插件不再包装或重新进入等待。
- 关闭插件会移除它的钩子和诊断。如果 `ptcNoArgs` 注册过运行时初始化器，卸载时还会按上述方式排空共享运行时。

## 开发

测试使用 Node 自带的测试运行器，不需要安装依赖：

```sh
npm test
```

测试使用临时目录中的合成夹具，不读取真实会话日志，也不修改任何基线。`npm run scan-errors` 读取 `$DSH_HOME`（默认 `~/.dsh`）下的本地会话日志，并且只读。它按结构化诊断标记、宿主错误码和低基数的未知失败聚合，把结果失败和子调用失败分开，兼容当前和已发布的 v3 日志结构，只统计请求时间窗内的记录。只有插件作为最后一个独立诊断块追加的标记才计入，原始工具输出或嵌套错误中看似标记的文本不计入。它报告同分组重复次数和“下一次同工具调用成功”的代理指标；这些只是代理指标，不代表重试、共同根因、真实节省或成功率。成功调用上的 `runtime/recovered` 标记单独计为恢复，失败的调用结果绝不会被计为已恢复。它不写文件，也不读取或写入 `tools/ptc-error-baseline.json`，已有基线保持不动。扫描器接受 `--since <天数>`、`--assist [小时]`（省略时默认 `24`）、`--verbose` 和 `--help`；旧 `--init` 只打印迁移信息，不扫描也不写入。支持 JSONL 和 zstd 压缩的会话日志。扫描器是开发工具，不包含在安装包中（`package.json` 的 `files` 不包含 `tools` 和 `test`）。

运行时代码在 `lib/`，显示用本地化元数据在 `locale/`，插件详情页和设计文档在 `docs/`，测试在 `test/`，开发用扫描器在 `tools/`。

## 许可

MIT，见 [LICENSE](LICENSE)。`lib/ptc-noargs.js` 包含 TLEWA/dsh-ptc-noargs 的代码（MIT），见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
