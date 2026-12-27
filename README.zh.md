# dsh-ptc-optimizer

[English](README.md)

一个面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的社区插件。当 PTC（编程式工具调用）的工具调用或 `run_code` 程序以可识别的方式失败时，它至多补一条诊断：一个紧凑标记，加上对失败原因和下一步尝试的简短说明。诊断只追加到可见的直接或外层失败，绝不改动程序可见错误、权限或原始 resolve 结果中的限制；失败保持失败。在 `danger-full-access` 会话中，插件还会在调用分派前移除工具参数中的 `sandbox_permissions` 和 `justification`（这是它唯一的参数改写），使无法放宽权限的升权请求不会导致调用失败。默认还会在真实的 `ask_user_question` 工具调度期间（包括其参数校验阶段）暂停符合条件的 `run_code` 执行预算，在程序自己的子调用发起审批提示期间同样暂停，并在程序调用 `wait_agent` 等待期间暂停；程序内的 `wait_agent` 只要调用者树里还有存活子代理，就会在自身超时后继续重新进入官方等待。旧的运行时兼容行为仍需显式开启。本插件不随 DSH 一起分发。

## 环境要求

- DSH `0.4.0-rc.1` 或更高的 `0.4.x`，按 `0.4.0-rc.1` 的 API 编写。组合包在 `engines.dsh` 中声明 `^0.4.0-rc.1`，DSH 在安装和加载时都会检查这个范围。仅支持 DSH 0.4。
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

启用后，插件观察 DSH 的工具结果，在真实的 `ask_user_question` 和 `wait_agent` 工具调度期间（其中 `ask_user_question` 包括其参数校验阶段）暂停 `run_code` 执行预算，在程序自己的子调用发起审批提示期间也会暂停，并在 `danger-full-access` 会话里于分派前移除工具调用参数中的 `sandbox_permissions` 和 `justification`。它不新增工具、面板或命令，不发起网络请求，也不发送遥测。除完全权限下的升权参数改写，以及 `waitForUser` 对共享 `wait_agent` 定义的包装（卸载时恢复）外，它的诊断路径只读：调用的程序、权限和原始超时值都保持不变，失败保持失败。完全权限守卫是唯一的参数改写，绝不改变调用的实际模式或权限。只有可见的直接或外层失败且下游决定为普通原生 accept 时，才可能追加一条标记；子调用结果和程序可见错误绝不会被改动。DSH 仍是执行、审批、权限、Schema、超时和沙箱的负责方，它的阻断、替换和脱敏决定仍然优先。

本文中，**直接**调用指模型直接发起的调用，**外层**调用指根 `run_code` 调用，程序内部的调用称为**子**调用。

| 类别 | 诊断内容 |
| --- | --- |
| `arguments` | 参数校验失败和工具参数上限。报告缺失或未声明的顶层字段、类型冲突，或超出工具上限的查询列表；当完整 schema 校验器接受顶层数值或布尔字段的无损转换时，诊断记为 `candidate`。根 schema 复杂时整项放弃，包括建议。 |
| `syntax` | 在 TypeScript 运行时上未能解析的 `run_code` 程序。程序格式受支持且失败尚未确认程序已执行时，按需重新解析原程序，而不依据错误文本判断，所以合法程序因其他原因（例如 `JSON.parse`）失败时不会得到语法诊断。只有解析器消息能给出报错位置；未确认的形状、删除或其他启发式结果只作为线索描述，不给出报错行列号。开启 `syntaxRepair` 时，候选必须经整段程序重新解析证明；候选若标出行列，那是经验证的编辑点，不是解析器位置。运行时语言未知，或程序格式缺失或不受支持时，仅对明确的语法错误信号（例如 `code run failed (syntax error)`、`ERR_INVALID_TYPESCRIPT_SYNTAX`）给出通用建议，不给出位置或候选；其他具名语言不产生语法诊断。Node 无法在 strip-only 模式下擦除的 TypeScript（`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`）既不给出位置也不给出候选。超过 256 KiB（UTF-8 字节）的程序不会交给语法解析；纯文本提示仍可运行。程序不会被改写。 |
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
- `recovered`：显式开启的运行时设置真正释放了保留环境、重试了一次调用，且重试后的调用返回的是成功的工具结果。之前程序保留的变量和资源已被清除。它报告的是运行时恢复，不代表业务目标已经达成。重试的 promise 被拒绝时不会记录恢复；重试后仍然失败的调用会得到自己的失败诊断（或 `runtime/suggested` 的释放说明），不会标为 `recovered`。该标记作为内容追加到成功结果上，报告的是运行时恢复，不是失败诊断。

每个类别都可以用 `suggested`；`candidate` 只用于 `arguments` 和 `syntax`，`recovered` 只用于 `runtime`。标记只包含格式版本、类别和动作，绝不携带原始参数、程序文本或文件内容。没有标记的失败不算作已帮助，标记计数也只是代理指标，不代表成功率。它们不能证明模型得到了帮助或失败已被修复；没有模型 A/B 对照时，插件不声称降低纠错成本或任何其他收益。

没有适用的诊断时，失败结果原样返回。成功的调用保持原样，只有在运行时兼容设置真正释放了保留环境、重试一次且重试后的工具结果为成功时，才通过原生 accept 把 `recovered` 标记追加到其内容，同时保留原有字段。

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
| `tools` | `string[]` | `["bash", "pwsh", "write", "edit", "run_code"]` | 哪些工具的升权失败会得到建议；空数组关闭这项建议。完全权限下的升权参数守卫不受此列表限制。 |
| `argRepair` | `boolean` | `true` | 分析失败的参数、路径和锚点并给出诊断；不改写参数、路径或锚点。 |
| `syntaxCheck` | `boolean` | `true` | 对格式受支持且失败尚未确认程序已执行的 `run_code` 程序，在语法失败后按需重新解析。报错位置只来自解析器消息；启发式结果只作线索，经验证的候选坐标是编辑点。不做预检解析，也不改写。 |
| `syntaxRepair` | `boolean` | `true` | 配合 `syntaxCheck`，补上经重新解析证明的候选写法；标为 `candidate`，从不应用。 |
| `waitForUser` | `boolean` | `true` | 等待处理。对于预算有限且请求中有可用 `ask_user_question` 或 `wait_agent` 绑定的合格根 `run_code` 调用，执行预算在对应的真实工具调度期间暂停（`ask_user_question` 包括其参数校验阶段），并在该调用结算时结束；参数校验拒绝请求时暂停立即解除。程序内的 `wait_agent` 调用返回 `{ timedOut: true }` 时，只要调用者树里还有另一个存活子代理，插件就重新进入官方等待；不再有存活子代理时，保持官方超时结果。同一时钟还会在该运行自己的子调用发起审批时暂停（例如更宽范围的 `sandbox_permissions` 重试），请求结算后恢复。排队和普通执行仍计入。剩余时间、取消和子调用限额仍然生效。原生 `wait_agent` 调用保持官方超时。与三个旧兼容开关以及始终开启的完全权限升权守卫相互独立。设为 `false` 且旧三项全关时，只会移除运行时观察器、`wait_agent` 包装和其他包装；完全权限守卫和结果诊断仍然存在。 |
| `ptcNoArgs` | `boolean` | `false` | 显式兼容：为 `scoped-repl` 运行时注册一次 DSH 的环境初始化器，只覆盖每个环境的第一个程序。 |
| `unboundedInteractive` | `boolean` | `false` | 显式兼容：当程序第一条顶层语句通过请求绑定的命名空间（通常为 `tools`）直接等待已配置的交互工具、`run_code` 未指定 `timeoutMs` 且 DSH 给出可靠上限时，把该次预算提高到 `min(runtime.timeout.maxMs, 600000)` 毫秒。 |
| `recoverEnvironment` | `boolean` | `false` | 显式兼容：在根 `run_code` 调度中，执行前的策略冲突以精确冲突拒绝后释放保留环境，并重试一次。 |
| `interactiveTools` | `string[]` | `["ask_user_question", "wait_agent", "trellis_wait"]` | `unboundedInteractive` 视为交互式工具的名单，只认直接调用。 |
| `blockingFields` | `string[]` | `["timeoutMs", "wait"]` | 为配置兼容保留可解析；不再影响超时或等待。 |
| `approvalFields` | `string[]` | `["sandbox_permissions"]` | 为配置兼容保留可解析；不再影响超时或等待。 |

默认的 `waitForUser` 处理、三个旧兼容开关以及完全权限升权守卫彼此独立：`waitForUser` 默认为 `true`，`ptcNoArgs`、`unboundedInteractive`、`recoverEnvironment` 分别默认为 `false`，而完全权限守卫始终安装。使用默认配置时，插件会安装 `tools/pre-execute` 上的完全权限守卫、运行时观察器（它还会为程序等待包装共享的 `wait_agent` 定义）、`waitForUser` 时钟守卫及其 prepend 的审批监听器，因此不是纯诊断配置。设置 `waitForUser: false` 且三个旧兼容开关全为 `false` 只会移除运行时观察器、`wait_agent` 包装和其他包装器，完全权限守卫和结果诊断仍然存在；没有任何配置能让插件变成纯诊断。

## 从旧版本升级

### 0.24.0 的变化

- 程序内的 `wait_agent` 调用重新支持超过自身超时继续等待。程序调用返回 `{ timedOut: true }` 时，只要调用者树里还有另一个存活的子代理激活，插件就重新进入官方工具；没有存活子代理后，保留官方超时结果。原生 `wait_agent` 调用保持官方超时。它在现有的 `waitForUser`（默认 `true`）下恢复了 0.20.0 移除的 0.19 适配（`lib/wait-agent.js`），不新增开关。
- 匹配的子级 `wait_agent` 调度会暂停 `run_code` 的同一个可暂停预算（与 `ask_user_question` 调度共用）；因此较长的等待不会被外层程序计时器切断。外部取消、中止、插件卸载、工具拒绝以及无存活子代理的限制仍会结束等待。即使请求中没有 `ask_user_question`，只要有可用的 `wait_agent` 绑定，运行也能获得可暂停时钟。
- 共享的 `wait_agent` 定义只在有 `waitForUser` 实例安装时被包装；每个包装器都会在 dispose 时恢复，也不会替换之后由他人安装的包装器。`waitForUser: false` 时，等待延长和 `wait_agent` 的预算暂停都会关闭。

### 0.23.0 的变化

- 恢复仅针对 `danger-full-access` 的升权参数守卫。插件在 `tools/pre-execute` 上以 prepend 方式安装监听器：先解析本次调用的沙箱模式；当模式为 `danger-full-access` 且参数含有 `sandbox_permissions` 或 `justification` 时，用一份去掉这两个字段的副本替换参数。覆盖所有工具，包括 DSH 自己的工具族和第三方工具。完全权限下没有任何模式更宽，这对参数只可能是 no-op 或校验错误：调用保持当前模式和权限，不会发起审批，空 justification 之类的畸形组合也不再让调用失败。受限模式、这些模式下的真实放宽请求、未知模式以及无法解析策略的调用都保持原样。宿主执行对象无法改写时，守卫记录警告并保持调用不变。该守卫没有配置开关，也不受 `tools` 列表限制。

### 0.22.0 的变化

- `waitForUser` 现在也覆盖审批等待。当符合条件的根 `run_code` 调用拥有可暂停时钟时，由该运行自己的子调用发起的审批（例如 `bash`、`pwsh`、`write`、`edit` 上更宽范围的 `sandbox_permissions` 重试）会暂停执行预算，直到决定结算后再恢复。该监听器是只读的：它以 prepend 方式接入 `approval/request`，只为包住审批应答链，绝不认领或修改决定，并且只在 `waitForUser` 开启时存在。不在匹配子调用内发起的审批、父 token 不属于该运行的子调用上的审批，以及 DSH 无需等待就给出决定的情形（`never` 策略、无可用通道）都保持原有行为。
- 旧的自动移除 `sandbox_permissions`/`justification` 参数仍然保持移除。DSH 已把“请求当前模式”视为 no-op 而不是失败，因此该改写既无用也与只读架构冲突；真正遗留的人工等待问题是预算，现由可暂停时钟覆盖。`approvalFields` 仍为配置兼容而保留、不再生效。（0.23.0 恢复了只针对完全权限的窄守卫；见上。）

### 0.21.0 的变化

- 失败诊断不再使用 `block` 或重建反馈，而是通过宿主原生 `accept.content` 追加一个标记块，同时保留所有原有内容块（包括 `Error: ` 前缀）、`isError`、`error`/`info`、`meta` 和已有 contexts。程序可见错误不再改变，因此捕获 PTC 失败的程序拿到的仍是宿主原错误；被捕获且已消化的失败不会加标记，捕获后重抛同一异常按最终未消化失败单独处理。带 `meta` 的失败结果现在也可以获得诊断，并保留其元数据。
- 只有可见的直接或外层失败能被诊断。子调用及其决定、结果、错误和内容永远不会被改动。子失败只有与未捕获的 `ToolCallError` 形成唯一且精确的关联时，才在外层根上诊断；被捕获且已消化的失败、取消、歧义、检测到的改写或脱敏、或任何无法证明的情况保持静默。捕获后主动重抛相同异常按最终未消化失败处理。显式恢复成功时，`runtime/recovered` 状态丢失告知仍会追加。
- 新增 `waitForUser`，默认 `true`。即使显式设置 `timeoutMs`，符合条件的 `run_code` 执行预算也会在真实的 `ask_user_question` 工具调度期间（包括其参数校验阶段）暂停，并在该调用结算时结束；参数校验拒绝请求时立即解除暂停。排队和普通执行仍会计时。它不改变原始 resolve 结果、原始 spec、回答/跳过的返回值或子调用额度。在 0.21.0 中，纯诊断要求 `waitForUser: false` 且旧三项兼容全关；旧三项仍默认关闭、显式开启。（0.23.0 的完全权限升权守卫始终安装，因此现在没有任何配置是纯诊断。）
- 运行时能力按 provider 共享，带引用计数且按当前 dispatch 的参与观察者生效。一个实例退出，或仅在 `unboundedInteractive` 实例旁开启 `recoverEnvironment`，不再清掉另一个实例的预算策略；最后一个相关引用释放共享包装器或环境初始化器。见“行为与限制”。
- 证据匹配更窄：基于失败文本的建议只使用捕获的程序输出与栈帧之前的失败证据，并要求可识别的失败头部形状。只有解析器消息能提供语法报错位置；未确认的形状、删除或其他启发式结果仍只是没有报错行列号的线索，旧有的 `line 0` 与无证明的转义猜测都已移除。候选坐标是其经重新解析证明的编辑点，不是解析器位置。Node 无法擦除的 TypeScript 不给位置或候选。扫描器分列根工具结果标记与子调用仅日志标记，`run_code` 不参与时间相邻配对，也绝不计算帮助率或修复率。

### 更早的行为变化（0.21.0 之前）

旧版本会在调用执行前改写调用。除 0.23.0 新增的完全权限升权参数守卫，以及 0.24.0 在 `waitForUser` 下恢复的程序 `wait_agent` 等待适配外，这些自动改写仍然被移除：下方的兼容开关只覆盖各自明确说明的有限运行时场景，默认的 `waitForUser` 守卫处理等待的计时，不改写调用、权限或原始限制。

- 旧版的自动摘除升权参数、逐程序注入的绑定 prelude、位置参数映射、`text` → `content` 别名、类型转换、截断、推导 `description`、跨调用学习上限，以及锚点、路径、搜索和读取窗口改写、语法改写、无界截止时间放宽（由下文所述有界的 `unboundedInteractive` 兼容替代）和自动 `wait_agent` 延长已于 0.20.0 移除；0.24.0 在 `waitForUser` 下恢复程序 `wait_agent` 的等待适配。原本会被改写的失败现在保持失败，适用时附带一条诊断。除在完全权限下移除升权参数，以及在 `waitForUser` 开启时包装共享 `wait_agent` 定义的 execute 外，插件不再写 `exec.arguments`、程序、工具定义、权限或原始超时值。提问等待守卫可能交给运行时一份带可暂停时钟的副本；显式开启旧兼容开关后仍可能如下文所述进行有界预算提升或运行时环境变更。
- 配置键名、类型和类型检查保持不变。`argRepair`、`syntaxCheck` 和 `syntaxRepair` 默认仍为 `true`，但现在只控制分析。`tools` 现在控制升权建议。
- `ptcNoArgs` 现在的默认值是 `false`。旧的 `true` 只启用每个运行时一次的 `scoped-repl` 环境初始化器；不再向每个程序注入 prelude，因此环境里第一个程序之后的绑定调用不会被归一化。
- `unboundedInteractive` 现在的默认值是 `false`。旧的 `true` 只启用上面所述的有限预算提升，不再按字段名猜测并放宽截止时间，绝不设为 `null`，本身不修改 `wait_agent` 定义，没有可靠宿主上限时不做任何改动。
- `recoverEnvironment` 是新增项，默认 `false`。设为 `true` 可保留旧版的执行前环境恢复：只匹配精确的策略冲突拒绝，成功释放后重试一次。DSH 0.4 的 provider 通常自行重建环境而不再拒绝，因此这个开关主要面向仍会拒绝的 provider。
- 开发用扫描器为只读：既不读取也不写入 `tools/ptc-error-baseline.json`，旧 `--init` 只打印迁移信息，不写基线。

## 行为与限制

- 不自动修复，也不在显式恢复开关之外重试。除下文所述在完全权限下移除升权参数，以及在 `waitForUser` 开启时包装共享 `wait_agent` 定义的 execute 外，插件绝不改写参数、程序文本、工具定义或权限，失败保持失败。
- 在 `danger-full-access` 会话中，插件在分派前从每次工具调用的参数里移除 `sandbox_permissions` 和 `justification`，覆盖 DSH 自己的工具族和第三方工具，没有配置开关，也不受 `tools` 建议列表限制。模式来自 `sandboxPolicy.resolve({ session })`；只有明确得到 `danger-full-access` 才处理，受限模式、未知模式以及无法解析策略的调用都保持原样。完全权限之上没有更宽的模式，这类请求只可能是 no-op 或校验错误：调用保持当前模式和权限，不会发起审批，空 justification 之类的畸形组合也不再让它失败。监听器以 prepend 方式接入 `tools/pre-execute`，让参数在其他策略读取前就确定，并且始终只调用一次 `next()`。执行对象无法改写时，守卫记录警告并保持调用不变。
- 默认 `waitForUser` 下，符合条件的 `run_code` 会使用带可暂停时钟的运行时副本，因此预算在真实的 `ask_user_question` 工具调度期间（包括其参数校验阶段）暂停，并在该调用结算时结束；参数校验拒绝请求时暂停立即解除，排队和普通执行仍会计时。程序自己的子调用发起审批时，同一时钟暂停到该决定结算，因此人工审批不再消耗程序预算。匹配的 `wait_agent` 子级调度也会暂停时钟；官方结果返回 `{ timedOut: true }` 后，只要还有另一个存活子代理，插件就重新进入该等待，避免长等待被外层运行计时器切断，等待结算后预算继续计时。原始解析结果、原始 spec 和子调用额度不变，普通执行仍会超时。此外，显式开启 `unboundedInteractive` 时可以提高一次有界的首次预算，但不会覆盖显式 `timeoutMs`，也绝不把预算上限移除或设为 `null`。唯一的重试是 `recoverEnvironment: true` 匹配时的单次环境释放重试。
- 每个符合条件的直接或外层失败调用至多一条诊断。它通过普通原生 `accept` 决定的 `content` 追加为一个独立文本块。插件只依据自己观察窗口内可确认的内容决定：原生 accept 决定、原始内容、`error`/`info`、`meta`、已有 contexts 和可见文本。只有结算后的结果仍是失败、这些观测到的结果字段仍与有界快照一致、没有替换 `content`/`value`、尚无标记且没有可检测的改写或脱敏时才追加；这些值的嵌套原位变更在能够安全比较时也纳入快照。比较超出上限、无法读取或以其他方式不安全时不追加。插件不能保证发现所有第三方变化，或尚未执行的处理器造成的变化。所有原始块（包括任意 `Error: ` 前缀）保持原位；`isError`、`error`/`info`、`meta` 和已有 contexts 保持，插件不新增用户消息或 contexts。带 `meta` 的失败同样符合条件并保留元数据。在此窗口内能检测到的 `block`、替换 `content`/`value`、改写或脱敏会原样透传，不附加标记。成功的调用除显式 `runtime/recovered` 告知外保持原样。
- 只有可见的直接或外层失败会被诊断。子调用及其结果、决定、错误和内容永远不会改变。子失败只有在根本身是 `CODE_RUN_FAILED`、开头的 `ToolCallError` 文本与某个原始子失败严格相等、该子失败最终可见正文与已记录的可见快照一致且关联唯一时，才能在外层根上诊断；诊断使用该子调用的定义和结果，标记仍只追加到外层根。被捕获且已消化的子失败、不同的根错误、普通日志、取消、多个匹配、缺失或冲突的 token、过早或重复的完成，以及任何不确定的关联都保持静默。捕获后主动重抛相同异常属于最终未消化失败；该关联不能证明程序从未捕获过它。宿主在分派前产生的原生无参绑定错误，只有在完全没有子失败时才保留有证据的根 usage 提示。
- 结构化失败身份优先。审批、取消/中止、权限/拒绝、不可用/不支持、自动复核和宿主拒绝错误即使正文看起来像参数或路径失败，也会原样透传、不补诊断；同时命名校验的拒绝身份不算拒绝。没有结构化拒绝身份时，开头的取消/中止文本仍会抑制诊断，拒绝文本仍会抑制本地证据；`INVALID_ARGS` 码或 `invalid arguments:` 消息才可能进入参数诊断。
- 失败证据来自宿主的结构化错误身份、结算后的可见失败封装，以及本次原始程序或参数。`Captured output:` 之后的文本和栈帧会被忽略，因此程序日志或消息中引用的另一个错误不会触发建议。根 `run_code` 程序失败不会用该请求自己的参数或本地文件来诊断。只有真实解析器消息能提供语法报错位置。未确认的形状、引号配对或删除证据只标为线索，不提供报错行列号，也绝不是解析器位置；绝不编造 `line 0`。候选若显示坐标，那是经重新解析证明的编辑点，不是解析器位置。Node 无法擦除的 TypeScript（`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`）既不给位置也不给候选。建议绝不改写或执行任何内容。
- 只有本地工具 `read`、`edit`、`grep`、`glob` 和 `bash` 失败，且 `argRepair` 开启、调用不是远程宿主调用（未设置 `exec.host`）时，才会考虑本地证据。远程宿主调用、无法识别的工具或失败形态，以及拒绝，会在检查根目录之前直接跳过本地证据。只使用调用本身提供的路径参数，绝不使用从错误文本中解析的路径；超出工作区根目录的路径（包括经过符号链接或 `..` 的）会被拒绝。目录证据最多采样 128 个原始条目，按名称排序后最多引用 10 个可见条目；只有 missing-read 失败且采样未截断时，才可能指出一个仅字母大小写不同的唯一常规文件。没有可靠根目录时，插件仅验证宿主报告的根目录是否为存在的绝对目录，不解析目标路径、也不列出目录，诊断保持通用。不会引用无关的文件内容。不向磁盘写入内容，也不记录真实日志。
- 除默认的 `waitForUser` 处理外，三个旧兼容开关都是显式选择加入、默认关闭。只要有任何运行时能力处于活动状态（包括默认的 `waitForUser`），插件就会注册一个只读的 `tools/execute` 观察器、`waitForUser` 开启时的一个只读 `approval/request` 监听器，以及共享的运行时包装。`waitForUser` 开启时，该观察器还会在程序 `wait_agent` 调度前包装共享 `wait_agent` 定义的 execute。能力按运行时 provider 以引用计数共享于多个插件实例；每次 dispatch 只应用加入该次 dispatch 的观察者所启用的能力。它的 `unboundedInteractive` 工具集是该 dispatch 中各启用观察者的并集；恢复或提问等待行为要求同一次 dispatch 中有启用该能力的观察者。一个实例退出只释放自己的引用；最后一个相关引用才会恢复对应包装器，provider 被替换会退役旧安装。兼容层失败只记警告，不影响原始调用和诊断。`waitForUser: false` 且三个旧兼容全关时不安装任何运行时观察器或包装；始终开启的完全权限升权参数守卫和结果诊断仍然存在。
- `waitForUser`（默认 `true`）只在以下条件同时满足时生效：根 `run_code` dispatch 通过自己的受跟踪 provider 解析出有限数值预算，请求中存在真实可用的 `ask_user_question` 或 `wait_agent` 函数绑定，并且有启用 `waitForUser` 的观察者加入了该 dispatch。插件为根调用提供一个等效的可暂停时钟。真实的 `ask_user_question` 或 `wait_agent` 工具正在调度期间（`ask_user_question` 包括其参数校验阶段）时钟暂停，该调用结算时结束暂停；参数校验拒绝请求时暂停立即解除。程序运行期间以及该交互调用仍在排队启动期间，执行预算继续计时。程序文本绝不被检查，因此动态解析的工具名和更早程序保留的工具引用在实际调用绑定工具时都会生效；不依赖调用的书写形式。不会读取提问内容，调度开始前不会暂停时钟，也不给人工等待设固定超时。同一时钟还会在该运行匹配的子调用发起审批期间暂停：插件在该子调用的 `tools/execute` dispatch 外围进入运行的等待上下文，因此该子调用工具体内发起的审批（例如更宽范围的 `sandbox_permissions` 重试）会暂停到决定结算。子调用 dispatch 之前发起的审批（pre-execute 阶段的 `ask` 决定）或不在匹配子调用内的审批不覆盖。监听器绝不认领、读取或修改决定，只包住应答链，并在成功、拒绝和失败时都恢复。显式 `run_code timeoutMs` 仍然定义执行预算，但真实的 `ask_user_question` 或 `wait_agent` 调度从预算中排除；该调用结算后，剩余执行时间、外部取消和子调用限额继续生效。已调度的提问调用期间发生的外部取消立即生效。没有实际的 `ask_user_question` 或 `wait_agent` 调度时，普通执行仍消耗原预算并按执行时间超时；没有合格有限预算或绑定的调用不会获得这个时钟。此外，程序中的 `wait_agent` 工具返回 `{ timedOut: true }` 后，只要调用者树里仍有另一个存活的子代理激活，插件就重新进入官方等待；不再有存活激活时保留官方超时结果。原生 `wait_agent` 调用保持官方超时。等待发生在匹配的子级调度内，因此整个重试循环期间预算都保持暂停。插件不改变原始 resolve 结果、原始 spec、回答/跳过的返回值或 `maxSubCalls` 额度；恢复重试使用同一时钟。内部执行副本不保证与原始 spec 是同一个对象。
- 参数诊断保持保守，且只检查顶层。根 schema 必须是简单的对象根结构；复杂或无法识别的根 schema（例如 `$ref`、`anyOf`、`oneOf`、`allOf`、`nullable` 或 `patternProperties`）会被整项放弃，包括建议。只有从 DSH 安装中取得完整校验器，且原始参数校验失败、把顶层字段做无损转换（规范整数文本转 `number`/`integer`，或 "true"/"false" 转 `boolean`）后整份参数能通过校验时，`arguments` 诊断才是 `candidate`；没有该校验器时只给建议，不产生 `candidate`。在简单根结构内，未知字段结构、嵌套值和联合类型交给校验器，不做猜测；消息只写字段名和期望类型，不回显提供的值。
- `ptcNoArgs` 只覆盖 TypeScript 且运行时支持环境初始化器的 `scoped-repl` 程序，`function-body` 程序不在覆盖范围内。它在每个 runtime provider 上通过官方单槽只尝试注册一次，并由所有启用实例共享。初始化器在每个新环境的第一个程序运行前执行一次；同一环境的后续程序不会获得它。它的 disposer 会排空共享运行时状态，且只在最后一个启用实例释放时才调用，影响该运行时上的所有会话；排空失败时会保留并在宿主阻止新执行期间重试。不受支持的运行时和注册失败会警告并跳过。
- `unboundedInteractive` 只认这样的程序：不超过 256 Ki 个 UTF-16 码元，且第一条顶层语句（允许前置空白或注释）恰好是 `await <namespace>.NAME(` 或 `const`/`let`/`var x = await <namespace>.NAME(`，其中请求把 `<namespace>`（通常为 `tools`）绑定为全局命名空间，并拥有已列入交互工具配置的自有函数 `NAME`。只对前 4096 个 UTF-16 码元做词法分析。别名、`return`、可选链、解构、后续语句、嵌套或条件中的调用，以及 `timeoutMs`、`wait`、`sandbox_permissions` 等字段键都不算。只有根 `run_code` 调度的第一次解析可能命中，且必须经过受跟踪的运行时 provider、使用该调度自己的程序，并且不能把其他 agent 写成 state owner；不匹配的解析不会消耗这次机会。显式 `timeoutMs`（包括 `null`）始终优先，即使解析请求漏掉了它。当 `runtime.timeout.maxMs` 是可靠的正有限宿主上限、调用未设置 `timeoutMs`，且解析出的预算低于该上限时，预算提高到 `min(runtime.timeout.maxMs, 600000)` 毫秒；没有可靠上限或当前预算已达到或超过上限时不改动预算。`approvalFields` 和 `blockingFields` 不会延长等待。这一源码形状规则只属于 `unboundedInteractive`；`waitForUser` 跟随实际的 `ask_user_question`、`wait_agent` 调度以及匹配子调用的真实审批请求，从不检查程序文本。
- `recoverEnvironment` 只匹配活跃的根 `run_code` 调度中执行前的精确 `PTC_RUNTIME_CONFLICT` 策略冲突，需要运行未被取消、运行规格由该调度解析且其 program 等于本次调用代码、state owner 是调用方 agent，且 provider 保留状态并能释放。释放失败时保留原错误，释放期间取消则不重试。只有在释放和重试都发生、重试的 promise 未被拒绝且工具结果为成功时，才会出现 `recovered` 标记。重试的 promise 被拒绝时不会记录恢复。重试后仍然失败的调用绝不会标为 `recovered`：它只保留一条标记，在建议或候选消息后追加 ` Environment released; variables lost.`；没有匹配到诊断时则给出 `runtime/suggested` 的释放说明。释放和重试共享同一次 resolve 结果；`waitForUser` 生效时也共享其可暂停时钟，因此两次尝试都排除人工等待，重试不会获得新预算。该标记报告的是运行时恢复，不代表业务目标已经达成。
- `waitForUser` 开启（默认）时，插件在程序调用被调度前包装共享的 `wait_agent` 定义。官方返回 `{ timedOut: true }` 后，只要调用者树里还有另一个存活的子代理激活，程序调用就重新进入同一官方等待；没有时返回该超时结果并停止。原生 `wait_agent` 调用保持官方超时。匹配的 `wait_agent` 子级调度会暂停可暂停预算直到等待结算；取消、中止、插件卸载和工具拒绝仍会结束它。显式开启 `unboundedInteractive` 时，仍可按上文为直接的首条调用提高一次有界的整体预算。
- 关闭插件会移除它的钩子和诊断并清空关联状态。共享运行时能力按实例释放；只有最后一个相关安装引用才会恢复包装器，`ptcNoArgs` 的清理（会排空共享运行时）只在最后一个启用实例释放时执行。运行时清理失败会记日志，绝不改变调用结果。

## 开发

测试使用 Node 自带的测试运行器，不需要安装依赖：

```sh
npm test
```

测试使用临时目录中的合成夹具，不读取真实会话日志，也不修改任何基线。`npm run scan-errors` 读取 `$DSH_HOME`（默认 `~/.dsh`）下的本地会话日志，并且只读。它按结构化诊断标记、宿主错误码和低基数的未知失败聚合，只统计请求时间窗内的记录。根工具结果行（模型可见反馈）与 PTC 子调用行（仅日志观察）分开报告，按来源分别统计标记数，绝不合并成帮助率或收益率。只有插件作为最后一个独立诊断块追加的标记才计入；原始工具输出或嵌套错误中看似标记的文本不计入，而历史同协议根标记会被计入，不推断插件版本。它报告同分组重复次数，以及“之后同一工具调用成功”的时间相邻观察；这些是描述性计数，不代表重试、共同根因、真实节省、成功率或修复率，且 `run_code` 不参与配对，因为后续程序可能无关。成功调用上的 `runtime/recovered` 标记单独计为恢复，失败的调用结果绝不会被计为已恢复。它不写文件，也不读取或写入 `tools/ptc-error-baseline.json`，已有基线保持不动。扫描器接受 `--since <天数>`、`--assist [小时]`（省略时默认 `24`）、`--verbose` 和 `--help`；旧 `--init` 只打印迁移信息，不扫描也不写入。支持 JSONL 和 zstd 压缩的会话日志。扫描器是开发工具，不包含在安装包中（`package.json` 的 `files` 不包含 `tools` 和 `test`）。

运行时代码在 `lib/`，显示用本地化元数据在 `locale/`，插件详情页和设计文档在 `docs/`，测试在 `test/`，开发用扫描器在 `tools/`。

## 许可

MIT，见 [LICENSE](LICENSE)。`lib/ptc-noargs.js` 包含 TLEWA/dsh-ptc-noargs 的代码（MIT），见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
