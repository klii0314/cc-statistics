# cc-statistics

在输入框正上方的横栏里显示这场对话的实时状况：首 token 时间、输出速度、token 总量、缓存命中率和花费。

```
TTFT 1.24s   TPS 52.3 token/s   tokens 1.54M   cache 88.40%   turn $0.0042   session $0.0421
```

[English](README.md) · **简体中文**

## 显示内容

| 项 | 含义 |
| --- | --- |
| `TTFT` | 从请求发出到第一个 token（思考 token 也算）。等待中显示 `…`，还没有响应时显示 `—`。 |
| `TPS` | 输出速度，单位 `token/s`。流式过程中是估算值（每 32 个片段刷新一次），响应结束时用 API 的 `output_tokens` 校正。整段一次性到达的回复（非流式回退、代理缓冲了事件）改按整个请求的耗时计算。 |
| `tokens` | 会话累计：每次请求的输入（未缓存 + 缓存写入 + 缓存命中）加输出，按 API 报告的用量累加。过千后显示两位小数（如 `52.11M`），以下直接显示整数。 |
| `cache` | 缓存命中率：`cache_read_input_tokens ÷ 全部输入 token`，两位小数。 |
| `turn` | 本轮到目前为止的花费。 |
| `session` | 整个会话到目前为止的花费。 |

`TTFT`、`TPS` 只跟随主对话循环的最新一次请求；`tokens`、`cache` 把每个子代理回合也计入，两个花费是全量数字。

## 菜单

横栏最左侧的 `☰` 打开一个面板：显示项、币种与模型、按模型汇总、费率字段。

**显示项** —— 六个开关（`✓ ttft`、`· tps` …）。隐藏的项完全不占位。选择是全局的：任一对话改动后，其他会话在几秒内同步。

**币种与模型** —— `$` 或 `¥` 立即切换 `turn`、`session` 的符号，以及旁边费率字段的单位。选 `¥` 时出现 `fx` 字段（每美元兑人民币，默认 7.2），引擎账本的美元金额、pricing.json 的费率、菜单里填的费率都按它换算：在 `$` 下填的费率记作美元，切到 `¥` 时显示成人民币，反之亦然，所以切换币种后你填的数字含义不变。后面的名字是最近一次回答的模型；按 `⟳` 可以在本会话回答过的模型间切换，四个费率跟着当前模型走。`reset rates` 清除所有在横栏里填过的费率，交回 pricing.json 或引擎账本计价。

**费率** —— `input`、`output`、`cacheRead`、`cacheWrite` 四个字段，单位是按所选币种计的百万 token 价格。输入数字后按回车保存。

- 字段里显示当前生效的费率；流式回答导致横栏重绘时，打了一半的数字会保留。
- 切换币种时会清除尚未提交的费率，显示换算后的生效费率。未提交的汇率会保留。
- 只保存你填的那个字段，另外三个继续跟随 pricing.json（该模型的行、模型 id 里包含的其他行，或兜底行），所以改一项不会把其余三项冻结或清零。
- 打了一半的数字属于填它时的模型。如果回车之前另一个模型的响应到来，字段会显示那个模型的费率，回车保存的是字段里显示的值。
- 保存后会立即用已累计的 token 重算 `turn` 和 `session`：每个模型的 token 按它自己的费率计，缓存写入按 `cacheWrite` 计。
- 费率绑定到显示的模型。计价时按每条响应的 `usage.model` 匹配：先精确同名，再按 id 里包含的最长 key（如 `claude-sonnet-5-5-20260101` 里的 `sonnet`），最后用兜底行。
- 费率和显示项一样存在插件的 `$.store` 里，跨会话共享。

**按模型** —— 列出最忙的几个模型（最多四个，并受横栏行数限制），再加上当前正在编辑费率的模型；每行给出它用掉的 token，用插件自己的费率计价时还列出它分摊的金额，其余模型汇总成一行 `… N more`。引擎账本模式下只能逐模型看到 token，token 多的排在前面。

**更新** —— 行尾的 `update <版本>` 只在新版本存在时出现，执行 `claude plugin update <名字>@<市场>`（检查时找到的那份），运行期间显示 `updating…`，结束后提示结果；之后按提示 `/reload-plugins`。

## 安装

这个仓库本身就是一个 marketplace：`.claude-plugin/marketplace.json` 与 `plugin.json` 并列，指向仓库根目录。

从 GitHub 安装（Claude Code 2.1.275 或更新）：

```bash
claude plugin install cc-statistics --marketplace klii0314/cc-statistics
```

终端会话里也可以直接输入 `/plugin install cc-statistics --marketplace klii0314/cc-statistics`；桌面应用走 **+ → Plugins → Add marketplace**，填 `klii0314/cc-statistics`。选 user 作用域，之后的会话都会加载。

从自己的 fork 安装时，把 `klii0314/cc-statistics` 换成 `<你的账号>/cc-statistics`。

克隆下来的文件夹也可以作为本地 marketplace（路径换成实际位置）：

```bash
claude plugin marketplace add ./cc-statistics
claude plugin install cc-statistics@cc-statistics --scope user
```

同一台机器上一个名字只能对应一个 marketplace，因此「指向文件夹的同名条目」和「同名 GitHub 仓库」不能同时配置，需要先移除一个再添加另一个。

## 修改与更新

运行中的会话加载的是**安装时的那份副本**（`claude plugin list --json` 里的 `installPath`），不是仓库目录。改完代码后：

1. 把 `.claude-plugin/plugin.json` 的 `version` 加一；
2. 刷新安装副本：`claude plugin update cc-statistics`，或点横栏上的 `update` 按钮；
3. `/reload-plugins`（或重启应用）。

只改文件不 bump 版本会被当作「已是最新」，副本不更新，reload 后仍是旧代码——最常见的「改完没生效」。

`update` 按钮的判断有两条路径：文件夹安装比较文件夹自身的版本；GitHub 安装没有文件夹，插件会读 `known_marketplaces.json` 里的仓库地址，拉取仓库顶端的 manifest 比对。网络或来源不允许时不会出现按钮。

## 计费

**默认** —— `turn`、`session` 来自引擎的 `/cost` 账本：按模型官方价，缓存读写都已计入。账本以美元计价；没有自定义费率时选 `¥`，金额按菜单里的 `fx` 汇率换算。

**菜单里的费率** —— 上文四个字段：它们接管该模型的计价，所有金额都按累计的 token 计算。

**pricing.json** —— 服务商有自己的价格时（例如 `ANTHROPIC_BASE_URL` 指向中转），把文件放在一个不会被插件更新覆盖的位置：`~/.claude/plugins/cc-statistics/pricing.json`（Windows 为 `%USERPROFILE%\.claude\plugins\cc-statistics\pricing.json`）。两个位置都有时，以这里的一份为准。

旧版本写在插件**实际运行**目录（`installPath`）里的 `pricing.json` 仍会读取；但 `claude plugin update` 会换掉那份副本，文件不会跟过去，所以检测到时会提示一次，按提示把文件移到上面的稳定位置即可。

直接从文件夹加载的插件（开发模式）上方没有插件缓存，因此只读该文件夹里的 `pricing.json`；上面的稳定位置适用于安装后的副本。

```json
{
  "currency": "usd",
  "multiplier": 1,
  "models": {
    "claude-sonnet-4-5": { "input": 1, "output": 5, "cacheRead": 0.1, "cacheWrite": 1.25 }
  },
  "fallback": { "input": 1, "output": 5, "cacheRead": 0.1, "cacheWrite": 1.25 }
}
```

- 数值单位由文件的 `currency` 指定（`"usd"` 为默认，也可写 `"cny"`），是百万 token 的价格；横栏按菜单里的 `fx` 汇率换算成当前 `$`/`¥`。`cacheWrite` 不区分 5 分钟和 1 小时。
- 匹配顺序：精确 id → id 里包含的最长 key → `fallback`；都不中按 0 计，并在日志提示一次。
- `multiplier` 乘在所有金额上，包括菜单里填的费率；只写倍率时改为折算引擎账本。
- token 计数采用 Anthropic 的 usage 口径：`input_tokens` 不包含缓存读取和写入。中转商如果把缓存部分也算进 prompt token，输入会被重复计算、缓存命中率也会偏低。
- 文件在每轮开始时读取，改完下一轮生效；放在 `installPath` 的旧文件会继续生效，并提示一次新位置。
- `pricing.example.json` 只是结构示例，数字请换成你服务商的实际报价。

## 持久化与口径

`tokens`、`cache` 和自定义花费从插件第一次看到的响应开始累计。插件将用量和菜单里选中的模型保存到 `$.store`。新对话从零开始，`/clear` 只删除当前对话的存档。

同一目录下，即使开场白完全相同，插件也会按首条用户消息的 UUID 区分对话。恢复时只要这条消息的 UUID 保持不变，即使会话 ID 改变，也能找回原来的计数。如果引擎未提供消息 UUID，插件会改用会话 ID，此时更换会话 ID 可能无法找回原计数。

恢复已有回复的对话时，如果按目录和开场白只找到一份匹配的旧版存档，插件会将它绑定到当前对话。**如果多份旧存档都匹配，插件会保留它们，从新回复开始单独计数。** 这些旧存档缺少区分对话所需的标识。

插件只保存开场白和标识的摘要，短开场白仍可能从哈希值反推出来。会话启动时会清理 30 天未更新的存档，每个会话每天最多清理一次。

这些记录属于进程正在跑的那场对话：插件按「一个进程同时只有一场对话」来设计。

`session` 花费来自引擎，随会话重置属正常。

## 显示位置

横栏由 Claude Code 画在消息输入框正上方，桌面端、终端和移动端都显示。窗口最顶部没有插件可用的位置。显示的读数放不下当前宽度时，会按可用宽度折成多行，续行与第一项对齐；窄宽度下菜单也会把开关、币种行和费率字段分行排列。

## 开发

```bash
claude plugin validate --strict .
```

加 `--strict` 时，校验里发现的类型错误也会算作失败，所以这一步同时就是类型检查。

```bash
claude plugin test .
```

## 变更记录

见 [CHANGELOG.md](CHANGELOG.md)。
