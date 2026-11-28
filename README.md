# codex2api

把本机已登录的 Codex 包装为 OpenAI 兼容的 HTTP API，支持文生文、文生图、图生图和图生文。

`/v1/chat/completions` 使用常驻的 `codex app-server`：支持真正的文本增量、模型目录、系统/开发者指令、图片输入、推理强度、JSON Schema、token usage、取消，以及 Codex 已配置的内置工具、skills 和 MCP。图片生成类接口仍使用独立 `codex exec` 任务，以便收集生成文件。

启动后浏览器访问 `http://localhost:3010`，即可通过 Demo 页面体验全部功能。

## 启动

```powershell
npm install
npm start
```

Node.js 需要 20 或更高版本，且本机需已安装并登录 `codex`。当前 Codex CLI 必须包含 `app-server` 子命令。环境变量可直接在启动进程中设置；项目不会自动读取 `.env`。
Windows 下程序会默认从 `%USERPROFILE%\\.codex` 读取 Codex 登录信息，也可通过 `CODEX_HOME` 覆盖。

### 局域网部署与图片地址

当前部署的持久默认图片根地址为 `http://192.168.1.20:3010`。`src/config.js` 的 `publicBaseUrl` 优先使用启动环境中的 `PUBLIC_BASE_URL`，未设置或为空时使用此局域网默认值；返回的 `data[].url` 为该根地址加 `/files/<job-id>/result-1.png`。PoseWear 等局域网客户端可直接下载返回的 URL，无需替换 localhost 或增加 API 代理。`b64_json` 仍可按需使用。

本机后台由 Windows 计划任务 `codex2api` 调用 `scripts/start-background.ps1`。该脚本在守护进程启动时为未设置的 `PUBLIC_BASE_URL` 写入相同的局域网默认值；每次启动或故障重启的 Node 子进程都会继承它。显式环境变量优先，不更改 `API_KEY` 或其他认证配置。直接 `npm start`、启动助手启动以及计划任务重启均有源码中的默认值兜底，不能仅编辑 `.env` 后假定已生效。`.env.example` 只是配置示例。

要覆盖图片地址，在启动服务或守护进程的同一个环境中设置变量，例如：

```powershell
$env:PUBLIC_BASE_URL = 'http://192.168.1.20:3010'
npm start
# 或在这个环境中运行后台守护脚本：
# powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File D:\dev\codex2api\scripts\start-background.ps1
```

修改守护脚本或其启动环境后，需要重启守护进程；只重启 Node 不会让已经运行的 PowerShell 重新读取脚本。计划任务使用它自己的启动环境，不会继承另一个终端临时设置的变量；若通过计划任务覆盖地址，需让任务的启动环境提供该变量。服务 IP 或监听端口变化时同步更新 `PUBLIC_BASE_URL`。

重启前读取 `GET /api/ops/overview`，等待 `active` 为空（包括生图和改图），再复查一次并在空闲时重启。仅加载 Node 代码时，可使用 `scripts/restart-when-idle.ps1` 等待空闲后重启服务子进程；修改本次守护配置时，在同样确认空闲后用 `Stop-ScheduledTask -TaskName codex2api` 和 `Start-ScheduledTask -TaskName codex2api` 重启整个后台任务。状态 API 若启用鉴权，照常携带现有 Bearer Key。

验收时检查 `/api/ops/overview` 的 `service.publicBaseUrl` 是否为预期局域网地址；复用 `data/jobs` 内已有 `result-1.png`，请求 `http://192.168.1.20:3010/files/<job-id>/result-1.png` 应返回 200 和 `image/png`，带 `Origin` 的请求应带当前 CORS 策略的 `Access-Control-Allow-Origin`。自动测试使用生图测试桩验证 URL 构造、图片字节、静态文件跨域和认证边界，不调用真实生图模型。

可运行 `node scripts/verify-public-image-url.mjs` 自动执行上述验收：从已有结果选取一张图片，以测试桩调用实际 URL 构造函数，再通过配置中的局域网地址核对服务生效值、图片字节和 CORS/私有网络预检。此脚本不会调用模型；启用认证时在运行环境提供现有 `API_KEY`，限制 Origin 时可用 `TEST_ORIGIN` 指定允许的站点。若计划任务显示 Ready 但旧守护进程仍存活，须先核实其命令行及子进程，并在空闲后停止该旧进程树，再启动任务，避免重复实例。

2026-11-22 验收：44 项自动测试通过；现有图片任务成功结束且两次确认无活跃请求后，替换旧守护进程并由计划任务重新启动，再验证同一守护进程自动重启 Node 后地址仍为 `http://192.168.1.20:3010`。Windows 与 WSL 客户端通过该地址访问已有 PNG 均返回 200，图片字节一致，`Access-Control-Allow-Origin: *`，私有网络预检返回 204。全程未调用真实生图模型、未修改认证配置。最近一次验收结果保存在 `data/public-image-url-verification.json`（已忽略的运行数据）。

### App Server 配置

- `CODEX_APP_SERVER=true`：启用 app-server Chat Completions 后端。
- `CODEX_APP_SERVER_EXPERIMENTAL=true`：启用 app-server 实验协议字段。
- `CODEX_APPROVAL_POLICY=never`：HTTP 服务不代替用户处理交互式审批。
- `CODEX_SANDBOX=workspace-write`：每个请求只能写入自己的 `data/jobs/<id>` 工作目录。
- `CODEX_TIMEOUT_MS=600000`：请求与 turn 超时。

为了避免外部 HTTP 调用借服务访问内网，Chat Completions 的图片输入仅接受内联 `data:image/...;base64,...`。需要上传文件时使用 `/v1/images/analyze`。

## 接口

### 浏览器跨域访问（CORS）

默认 `CORS_ORIGINS=*`，允许网页直接访问局域网服务。支持 GET、HEAD、POST、OPTIONS；预检在鉴权前返回 204，允许浏览器请求声明的请求头（包括 Authorization、Content-Type），暴露 `X-Request-Id`，预检缓存 600 秒。JSON、multipart、静态文件和错误响应均遵循 CORS；实际 API 请求仍遵循已有 API_KEY 鉴权，不启用 Cookie credentials。请求旧式私有网络预检时返回 `Access-Control-Allow-Private-Network: true`。

如需限定网站，可将启动环境的 `CORS_ORIGINS` 设为逗号分隔的准确 Origin，例如 `https://example.com,http://localhost:5173`（不含路径和末尾斜杠）；空字符串禁止跨域，原有同源和非浏览器调用仍可用。修改启动环境后重启服务；本项目不会自动加载 `.env`。CORS 不能绕过浏览器的混合内容、设备本地网络权限或网络隔离；HTTPS 网页访问 HTTP 内网地址仍可能需要浏览器允许本地网络访问，或由可访问该内网的代理转发。

- `GET /health`
- `GET /v1/models`
- `POST /v1/chat/completions`（app-server 原生增量；支持 `stream: true`）
- `POST /v1/responses`
- `POST /v1/images/generations`
- `POST /v1/images/edits`（`multipart/form-data`）
- `POST /v1/images/analyze`（图生文，`multipart/form-data`）

### 模型容量与客户端历史压缩

`GET /v1/models` 保留标准 `object=list`、`data` 结构，扩展返回每个模型的 `reasoning_efforts`、`default_reasoning_effort`、`context_window`、`max_context_window`、`effective_context_window_percent`、`effective_context_window` 和 `max_output_tokens`。调用方通过请求的 `model`、`reasoning_effort` 切换模型和档位；先选模型，再读取该模型允许的档位。

容量优先来自 app-server 明确报告的字段，缺失时只补充服务同一个 `CODEX_HOME/models_cache.json` 中的匹配模型。缓存有效期为 24 小时，缺失、过期、损坏、时间异常或无法读取时不填缓存容量，未知数值明确返回 `null`；不会增加缓存里的隐藏模型。`capacity_metadata` 标记逐字段来源、缓存状态和获取时间，不返回缓存原文、账户身份或内部指令。`effective_context_window` 为默认窗口乘有效百分比向下取整，仅作目录预算参考；`max_context_window` 不代表当前窗口已启用。当前请求可能受 Codex 配置覆盖和后端差异影响，容量元数据不是实时执行保证。

顶层 `context_management` 提供客户端压缩约定及 `/context-management.txt` 说明地址。历史由客户端保存；可在预计输入、输出/推理预留与工具安全余量合计达到有效参考预算的 80% 时提前整理。该阈值可调。用现有 `/v1/chat/completions` 摘要已完成的旧历史前缀，保留原始系统/开发者指令、最近完整轮次和最新需求；工具调用与所有对应结果须成组保留或整体摘要，未完成调用不拆分。原始历史留档，摘要验证后才替换旧前缀，不提升摘要指令权限；摘要请求本身过大时按完整对话单元分块。HTTP 转接层不主动截断历史，也不提供独立 `/v1/compact`。

模型最大输出能力未知时 `max_output_tokens=null`；当前 HTTP 接口不透传输出 token 上限参数，也不支持请求切换上下文窗口，分别由 `output_token_limit_supported=false`、`context_window_selection_supported=false` 明确说明。详细触发公式、摘要提示词、重组顺序、图片/工具处理和失败恢复见 [压缩约定](public/context-management.txt)，局域网接入提示词见 [调用说明](public/lan-client-prompt.txt)。

验证：`npm test` 覆盖来源优先级、未知值、缓存有效期/异常/重复匹配、隐藏模型隔离、HTTP 鉴权及缓存更新。`python scripts/live-context-smoke.py` 使用合成历史真实验证目录、说明下载、摘要及摘要后的续接，默认通过局域网地址访问，可用 `TEST_BASE_URL`、`TEST_MODEL`、`CODEX2API_API_KEY` 覆盖；此脚本执行两次模型请求，结果写入已忽略的 `data/context-smoke/result.json`。2026-11-20 本轮 41 项自动测试通过，WSL 局域网实测也通过，续接保留文件名、记录总数及尚未完成的验收状态。

### 文生文

```powershell
curl.exe http://localhost:3010/v1/chat/completions -H "Content-Type: application/json" -d '{"model":"codex","messages":[{"role":"user","content":"你好"}]}'
```

兼容字段包括 `model`、`messages`、`stream`、`stream_options.include_usage`、`reasoning_effort`、`response_format` 和 `metadata`。`response_format.type=json_schema` 会映射为 Codex turn 的 `outputSchema`。

流式响应直接转发 `item/agentMessage/delta`，以 `data: [DONE]` 结束。非流式响应额外提供 `codex.thread_id`、`codex.turn_id` 和可用的 `codex.reasoning_summary`。

### 文生图

```powershell
curl.exe http://localhost:3010/v1/images/generations -H "Content-Type: application/json" -d '{"prompt":"雨夜的上海街头，电影感","size":"1024x1024","response_format":"url"}'
```

### 图生图

```powershell
curl.exe http://localhost:3010/v1/images/edits -F "image=@input.png" -F "prompt=改成水彩插画风格" -F "response_format=b64_json"
```

### 图生文

```powershell
curl.exe http://localhost:3010/v1/images/analyze -F "image=@input.png" -F "prompt=详细描述图片并识别其中的文字"
```

设置 `API_KEY` 后，请求需携带 `Authorization: Bearer <API_KEY>`。部署时 `PUBLIC_BASE_URL` 应设置为调用方可访问的地址；当前局域网部署使用 `http://192.168.1.20:3010`。不希望使用图片 URL 时使用 `b64_json`。

## 注意

### 运行看板与结构化日志

打开 `http://localhost:3010/dashboard.html`（首页右上角也有入口）。看板每 5 秒刷新，可暂停；隐藏的页面不轮询。包含活跃 HTTP 请求及其阶段、耗时和重试次数，本次服务启动后的成功/失败/取消统计、最近 60 分钟活动、近期平均/P95 耗时、RSS/堆内存、Token 用量、请求筛选、详情时间线及 NDJSON 日志导出。轮询不会调用模型，也不会计入业务请求统计。

每个业务请求响应带 `X-Request-Id`，错误 JSON/SSE 也带 `error.request_id`。可用此 ID、completion ID、模型、后端或错误码筛选。SSE 中的上游失败按实际失败计数，即使 HTTP 已经返回 200；断线按取消计数，结束事件不会重复计数。工具调用日志仅表示请求已转发给客户端，DSH 自己的执行/等待状态不属于本服务的活跃请求。

日志默认写入 `data/logs/events.ndjson`，可用 `LOG_DIR` 改目录。单文件最多约 5 MiB，轮转保留 5 个备份（`.1` 到 `.5`），总量约 30 MiB；序列化异步写入，队列最多 1000 条，磁盘失败不阻塞 API，看板显示写入失败和丢弃计数。内容包含请求开始/结束、模型/后端、工具数量、上游连接和响应状态、重试错误码、首输出延迟、工具名/调用 ID、thread/turn ID、Token 与耗时。字段采用白名单，绝不写入 Authorization、API Key、登录 token、消息正文、图片、工具参数/结果、原始上游错误或堆栈。

看板内存保留最近 1000 条事件、200 个已结束请求；重启会从当前日志文件末尾最多 512 KiB 恢复近期记录，计数和活动图从新进程重新开始。请求详情显示当前保留范围内的事件；更早的日志可查看轮转文件。导出为当前内存中最多 1000 条摘要（可按级别筛选）。

只读状态 API：`GET /api/ops/overview`、`GET /api/ops/requests/:id`、`GET /api/ops/logs?request_id=...&level=error&limit=100`、`GET /api/ops/logs/export`。全部遵循现有 `API_KEY` 鉴权；配置密钥时需在看板填写，密钥仅保存在当前页面内存，不写入浏览器存储。所有状态响应禁用缓存。已有请求取消、并发、日志脱敏、轮转/恢复、队列上限、磁盘失败及状态 API 鉴权测试。

不带工具的 Chat Completions 共用常驻 app-server，每次请求使用独立临时 thread。图像接口保持原有执行路径。

### 外部工具（DSH / OpenAI Chat Completions）

带 `tools`、`tool_choice` 或工具历史的请求走独立的 Responses 转接路径，只向模型提交调用方声明的 function tools；不会创建 Codex thread、临时工作目录，也不会运行 Codex 的文件、Shell、MCP、skills 或其他内置工具。工具由 DSH/客户端执行，服务只返回标准 `message.tool_calls`，并在下一次请求把 assistant 调用及 `role=tool` 转成 `function_call` / `function_call_output`，原样保留 `call_id`、名称、JSON 参数和结果（包括错误文本）。

为什么不用 dynamic tools：本机 `codex-cli 0.164.0-alpha.11.1` 的 `codex app-server generate-ts --experimental` 确认存在 `thread/start.dynamicTools`、`item/tool/call` 和 `{contentItems, success}` 结果响应，但 `thread/start` / `turn/start` 没有 `tool_choice` 或可确认的全局内置工具禁用字段。为确保只允许 DSH 工具，采用直接的 [Responses function-calling 协议](https://developers.openai.com/api/docs/guides/function-calling)，不伪装成已实现 app-server dynamic-tools 桥接。

- 支持非流式及 SSE；工具增量包含 `index`、`id`、`type`、函数名及参数片段，结束原因是 `tool_calls`。普通回答为 `stop`。
- 支持 `tool_choice=auto|none|required` 及指定已声明函数，支持 `parallel_tool_calls`。不支持的选择、重复工具名、非对象形式的 Schema 声明、孤立/重复/缺失的结果 ID、旧式 `functions/function_call` 和 `n!=1` 返回 400。标准 JSON Schema 原样交给上游验证，允许省略根 `type`、使用 `$ref` 或组合 Schema。旧 DSH 插件直接注册的参数字段简写（例如 `delete_records` 的 `action: {type: string, required: true}`）会转换为标准 `type: object`、`properties` 和 `required` 数组，字段描述及约束保留。2026-10-27 此兼容修复通过 15 项自动测试；3010 携带真实字段形状的声明测试返回 `SCHEMA_OK`，使用 `tool_choice=none`，未执行删除。
- 每次提交完整 `messages`，一个 assistant 的所有调用都必须回传结果后才能续接。可更换后续请求的工具列表。无服务端待处理调用、会话缓存或跨请求锁；并发请求完全独立，重启后仍可用完整历史续接。取消、断线和超时会中止当前上游请求并释放 reader/定时器。
- 当前此路径使用 `CODEX_HOME/auth.json` 中已有的 ChatGPT Codex 登录，只在内存读取凭据、只发往固定 HTTPS Codex 后端，不把凭据发送给 DSH。过期登录需通过 Codex 刷新；HTTP 401 返回明确提示。该 ChatGPT 后端是实验性兼容依赖，未来协议变化可能需要适配；API-key 登录模式暂不支持外部工具。
- `response_format`、`reasoning_effort`、内联图片可用于工具请求；`metadata`、采样参数和输出 token 上限当前不转发。工具结果目前接受文本/JSON/错误文本及 text 数组，不接受多媒体工具结果。`/v1/responses` 仍为原有文本接口，此次外部工具支持范围为 `/v1/chat/completions`。

验证：`npm test` 包含 HTTP/SSE、结构化工具历史、并发与取消清理测试（测试环境需允许 localhost 网络）。运行独立验证服务：`$env:PORT='3011'; $env:CODEX_APP_SERVER='false'; node src/server.js`；再运行 `node scripts/live-external-tools.mjs`，验证客户端真实执行两轮加法。`scripts/dsh-tools-smoke.py` 用本机 DSH SDK profile、独立 home 和 workspace 验证真实工具；需要安装 pydantic 的 Python。DSH 自己要求审批的工具仍由 DSH 决定，转接层不批准。

2026-10-27 本机验收：13 项自动测试通过；3010 真实客户端两轮调用分别得到 42、50（覆盖非流式、流式及 `role=tool` 续接），原 app-server 文本请求返回 `TEXT_OK`。实际 DSH SDK profile 成功执行 `skill`、`read`、`cordis_inspect_list`、`cordis_inspect_query`；`plugin_manager` 请求送达 DSH 后被其审批层拒绝，模型收到错误结果并解释原因。DSH 持久化事件（包含 `tool/call`、`tool/result`、执行路径、调用 ID 和审批结果）在 `data/dsh-tools-smoke/result.json`，此目录已被 Git 忽略。可设置 `TEST_BASE_URL=http://127.0.0.1:3010` 在正式本机端口重跑两个验收脚本。

额外并行实测脚本：`node scripts/live-parallel-tools.mjs`，验证两个同轮调用及倒序结果回传；最终 3010 实测通过，两个 `client_echo` 调用参数分别为 1、2，倒序回传后模型回答 `COMPLETE`。Codex 后端的并行参数可能只出现在 `response.function_call_arguments.done` / `response.output_item.done`，转接层会补发尚未输出的参数后缀；自动测试覆盖该行为。验收期间也观察到独立直连请求出现 `ECONNRESET`，此类传输故障会返回 502/SSE error，绝不会伪造工具成功或结束原因。

连接稳定性：临时网络错误（如 `ECONNRESET`、DNS/连接超时）及未完成的空响应，在尚未输出任何文本或工具调用时最多尝试三次，重试等待也计入原请求超时。出现文本或工具调用后绝不自动重试，避免重复工具调用。取消/断线立即停止重试并清理计时器。失败响应的 `error.code`、日志时间及重试次数用于区分传输错误、SSE 格式错误和协议错误；日志不包含请求正文、工具参数、凭据或原始上游错误。此修复后的自动测试为 20 项。

上游 HTTP 200 仍可能在 SSE 中返回 `response.failed`。这类事件会被安全分类为上下文超限、配额耗尽、限流、认证、工具 Schema 或服务端错误，向 DSH 返回可识别的固定错误描述和错误码，不透传可能包含私密输入的原始消息。已识别的临时服务端错误和限流仅在尚未输出时有限重试；上下文/配额/请求错误不盲目重试，也不自动截断消息。看板额外保留白名单内的上游错误码/类型、上游 response ID、输入字节数/条目数和工具 Schema 字节数；未知错误仍明确报告为未知。2026-10-28 回归测试为 28 项。

连接异常诊断会遍历 `cause` 和 `AggregateError.errors`，记录白名单内的底层错误码、错误类型、失败阶段，以及仅含本模块文件名/行号的安全调用位置；不记录原始异常消息或堆栈。网络不可达等临时错误可在输出前有限重试，证书/权限/请求配置错误不重试；无底层错误码的连接阶段 fetch TypeError 单独标记为 `UPSTREAM_FETCH_FAILED`。SSE 收到 `response.completed` 后立即完成并释放 reader，不再等待连接 EOF，避免完成后仍因连接保持或断流误报失败。此轮修复后的回归测试为 32 项。

更新后停止原来 `node src/server.js` 的进程，再在本目录以原有环境运行 `npm start`。项目不会自动加载 `.env`；如需加载，可在支持的 Node 版本使用 `node --env-file=.env src/server.js`。现有本机启动助手为 `C:\Users\liu\.codex\skills\codex2api\scripts\ensure-codex2api.ps1`，它只启动未运行的服务，更新时应先停止旧进程。

吞吐量和延迟取决于 Codex CLI、模型和账户配额。请遵守所使用账户与模型的服务条款，不建议将个人登录凭据直接暴露为公共服务。

### Native image runtime (2026-11-07)

Image generation requires a Codex binary with the image_generation feature enabled. The background supervisor re-discovers the newest installed Desktop binary on each restart unless CODEX_BIN explicitly pins one. Restart the supervisor after updating this script. GET /health includes image_generation.supported and codex_version. An unavailable runtime returns IMAGE_RUNTIME_UNAVAILABLE before invoking a model. Missing or incomplete outputs return IMAGE_OUTPUT_MISSING or IMAGE_OUTPUT_COUNT_MISMATCH; only final result-N images are returned, never reference inputs. Image requests support n=1..4. These checks preserve the existing text API.
