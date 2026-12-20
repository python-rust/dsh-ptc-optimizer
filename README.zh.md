# dsh-ptc-optimizer

[English](README.md)

一个面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的社区插件。它会在 PTC（编程式工具调用）的工具调用或 `run_code` 程序失败之前接手，避免模型只拿到一条没有上下文的错误：能验证的修正直接应用到执行副本，不能修正的失败则附上下一轮可用的证据。本插件不随 DSH 一起分发。

## 环境要求

- DSH `0.3.0-rc.1` 及以上、`0.4.0` 以下。组合包在 `engines.dsh` 中声明 `^0.3.0-rc.1`，DSH 在安装和加载时都会检查这个范围。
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

启用后，插件通过 DSH 的工具钩子工作，不新增工具、面板或命令。

| 方面 | 作用 |
| --- | --- |
| 升权参数 | 当 `sandbox_permissions` 和 `justification` 不可能放宽当前模式时将其摘掉；真正能放宽的请求仍交给 DSH 的审批流程。 |
| 无参绑定调用 | 在执行副本中把 `run_code` 程序里省略或为 `undefined` 的绑定首参补成 `{}`。 |
| 程序语法 | 用与运行时相同的 TypeScript 剥离器重新解析，修掉能验证的语法形状；没有可证明的修法时报告行、列和代码帧。 |
| 程序预算 | 程序调用交互式工具，或设置了审批字段、阻塞字段时，以无截止时间解析。 |
| 子代理等待 | 程序里的 `wait_agent` 调用会在调用方所在树里还有其他存活子代理时继续等待、越过自身超时；没有其他存活子代理时保留官方超时结果。打断、取消与清理仍由官方工具负责。 |
| 参数形状 | 在顺序明确时映射位置参数；schema 要求 `content` 且不声明 `text` 时把 `text` 移到 `content`；按已注册 schema 转换和截断数值，并从命令推导必填的 `description`。 |
| 路径与锚点 | 修正只差空白的编辑锚点，归一化路径写法，在唯一匹配时把读取或搜索改到最近的已存在目录，并移回越过文件末尾的读取窗口。 |
| 结果说明 | 解释无法修正的失败，例如工作目录不存在、读取目录、被 `read` 截断的 JSON、按错误字段读取的 MCP 结果、来自其他会话的 job id，以及模板字符串中的 shell 展开。 |

修正作用于调用或程序的执行，不改动记录下来的文本：模型发送的参数和代码保持原样。生成修正或说明时，结果会写明改了什么或发现了什么。

完整行为、保护条件和设计理由见 [docs/DESIGN.md](docs/DESIGN.md)（英文）。

## 配置

插件没有独立的配置页。在 profile 的 patch 文件（通常是 `$DSH_HOME/profiles/<profile>/cordis.patch.yml`）里覆盖 `ptc-optimizer` 行：

```yaml
- id: ptc-optimizer
  config:
    ptcNoArgs: false
    tools: [bash, write, edit, run_code]
```

| 键 | 类型 | 默认值 | 含义 |
| --- | --- | --- | --- |
| `tools` | `string[]` | `["bash", "pwsh", "write", "edit", "run_code"]` | 检查哪些工具的升权参数；空数组关闭这一项。 |
| `ptcNoArgs` | `boolean` | `true` | 程序相关能力（prelude、预检、程序修复）；`false` 全部关闭。 |
| `syntaxCheck` | `boolean` | `true` | `run_code` 程序的预检解析。 |
| `syntaxRepair` | `boolean` | `true` | 通过重新解析证明修法后应用；`false` 只报告不改写。 |
| `argRepair` | `boolean` | `true` | 参数、路径和锚点修正及相应的结果说明。 |
| `unboundedInteractive` | `boolean` | `true` | 让等待中的程序不设截止时间，并让程序里的 `wait_agent` 调用在还有其他存活子代理时越过自身超时继续等待。 |
| `interactiveTools` | `string[]` | `["ask_user_question", "wait_agent", "trellis_wait"]` | 以调用形状出现时视为交互式等待的工具名。 |
| `blockingFields` | `string[]` | `["timeoutMs", "wait"]` | 值表示子调用可能阻塞的字段。 |
| `approvalFields` | `string[]` | `["sandbox_permissions"]` | 可能触发审批等待的字段。 |

## 行为与限制

- 修正尽量避免猜测：语法修复必须让程序重新解析通过，参数修复必须满足声明的 schema（字段别名只在 schema 声明了目标字段且未声明该别名时使用），路径替换必须只有唯一匹配。这些检查是语法或 schema 层面的，不保证调用意图；改动重要时请看结果说明。
- 插件不会批准升权、放宽权限或编造理由。真正能放宽的请求原样交给 DSH 审批。
- 交互等待的判定在词法层面进行：藏在 `${…}` 模板替换里的等待不会被匹配；自定义的阻塞工具需要加入 `interactiveTools` 或 `blockingFields`。
- 程序里的 `wait_agent` 沿用官方收件箱规则：新消息、完成通知和用户插话会结束等待；排队到下一轮的输入、无关收件箱和代理状态变化不会。它的 `timeout_ms` 校验保持不变；程序外直接调用的 `wait_agent` 仍按官方超时。程序内只有调用方所在树里还有其他存活的子代理时才重新进入等待；没有时保留官方超时结果。
- 读取路径可能被改到最近已存在目录中同名的文件；结果会写明实际读取的路径。
- 为了给出路径、锚点和目录信息，插件可能读取调用涉及的本地文件。它不发起网络请求，不发送遥测。
- 关闭插件会移除它的钩子和结果说明；已经注册到当前运行时的程序前置代码（prelude）可能保留到 DSH 重载。

## 开发

测试使用 Node 自带的测试运行器，不需要安装依赖：

```sh
npm test
```

`npm run scan-errors` 读取 `$DSH_HOME`（默认 `~/.dsh`）下的本地会话日志并比较失败签名。`tools/ptc-error-baseline.json` 在本地生成并由 Git 忽略；用 `node tools/scan-ptc-errors.mjs --init` 创建或重建它。扫描器还接受 `--since <天数>`、`--verbose` 和 `--assist <小时>`。扫描器和 baseline 是开发工具，不包含在安装包中（`package.json` 的 `files` 不包含 `tools` 和 `test`）。

运行时代码在 `lib/`，显示用本地化元数据在 `locale/`，插件详情页和设计文档在 `docs/`，测试在 `test/`，开发用扫描器在 `tools/`。

## 许可

MIT，见 [LICENSE](LICENSE)。`lib/ptc-noargs.js` 包含 TLEWA/dsh-ptc-noargs 的代码（MIT），见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
