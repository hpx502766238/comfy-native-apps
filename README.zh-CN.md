# comfy-native-apps

ComfyUI原生应用工作流轻量执行器MCP，适合小模型

一个 9 工具的 MCP 服务器，只驱动 ComfyUI 原生的 `.app.json` 应用（内置的"构建应用 / Build App"功能），并管理渲染队列。它自己做 UI→API 转换，只用到 ComfyUI 稳定的核心 HTTP API，因此对接**无头**或**带前端**的 ComfyUI 都能用——**完全不依赖 artokun 的 comfyui-mcp / panel 插件**。

仅需 Node 18+（全局 `fetch`、`structuredClone`）。无需 `npm install`。

测试环境：ComfyUI **0.45.3**（前端 1.58.5），原生 `.app.json` 应用。

## 为什么

artokun 的 comfyui-mcp 暴露了约 38 个带 action 参数的工具（外加 3 个门面元工具和 96 个面板接口）。即使是它的紧凑模式，也会逼着模型走 `list → describe_tool → call_tool` 这条链，而 9B 级别的本地模型会在 `describe_tool` 上无限打转。这个服务器把中间层删掉：模型只看到 9 个单一用途的工具。

## 工具

| 工具 | 作用 |
|------|------|
| `list_apps` | 只给目录：所有原生 `.app.json` 应用的编号、名称、id、简短描述和输出类型 |
| `get_app_params(app)` | 单个应用的参数契约：每个输入参数（名称 + 类型 + 默认值；`COMBO` 输入还会带上完整的 `options` 可选值列表）和它的输出 |
| `run_app(app, inputs, wait_s?)` | 只填你要改的参数，做 UI→API 转换，入队并等待，返回图片（以及任何字符串输出）；视频返回可直接打开的 `/view` 链接。`wait_s` 是本次最多阻塞多少秒，`0` 表示只入队、立刻返回 `prompt_id` |
| `upload_file(path, subfolder?)` | 把本地文件（图片/视频/音频/mask）上传进 ComfyUI 的 input 目录；返回可在 `run_app` 的输入参数里直接使用的 ComfyUI 侧相对路径 |
| `download_output(prompt_id, index?, dest?)` | 把已完成产物**下载到本地文件**（`/view` 取字节后落盘），返回真实路径 `saved_to`。`dest` 可以是文件、目录或相对路径；省略则用 `DOWNLOAD_DIR`（默认 `<cwd>/downloads`）。本地 / 远程 ComfyUI 通用 |
| `queue_status` | 正在运行 + 排队的任务，附带最近完成任务的 `recent` 列表（默认 5 条，`recent: 0` 只看队列） |
| `job_status(prompt_id, wait_s?)` | 单个任务的状态 + 输出文件；`wait_s` 让它阻塞到任务结束（或超时），不用客户端自己轮询 |
| `clear_queue` | 清空排队中的任务 |
| `interrupt` | 停止当前生成 |

`list_apps` 只返回目录——某个应用的参数要用 `get_app_params(app)` 单独查，这样应用一多也不会用无关的输入项把模型淹没。`run_app` 的 `app` 可以是 `list_apps` 返回的编号、应用名或它的 id（相对 workflows 路径）；**同名应用要用 id 区分**。`inputs` 的键是 `get_app_params` 里的参数名（`prompt`、`seed`、…）。`seed` 设为 `-1` 会掷一个随机种子。
参数**只能**放在 `inputs` 对象里——顶层多出字段会被当成错误报出来，而不是静默改用默认值；参数名打错也会报错并提示去查 `get_app_params`。两种错误都在入队前拦下。
`COMBO` 输入**永远**带上 `options`——全部可选值——客户端据此画下拉框、模型直接选值，不用猜文件名；声明成 `STRING` 的端口没有可选值，自然不带。
显示类节点——`PreviewAny` / `PreviewImage` / `PreviewText` / `ShowText` / `Debug`（提示词预览、分辨率预览之类）——会被从参数列表里**自动过滤**掉：只要一个端口的目标全是这类节点，就当作脚手架而不是参数，`get_app_params` 里不会出现；若它还连着一个真实节点，则保留。
`job_status` / `download_output` 要的是 `run_app` 返回的 **UUID prompt_id**；`queue_status` 里的 `queue_number` 只是队列序号，仅任务排队期间可当作快捷方式使用。
`queue_status` 的 `recent` 读的是 ComfyUI 的 `/history`（ComfyUI 重启后清空），每条只给 `prompt_id`、`state`、输出文件名和完成时间；要某个历史任务的完整结果仍用 `job_status`。
**下载**：`download_output` 会把文件真正写到本地（从 `/view` 取字节），返回 `saved_to`。`dest` 传文件路径（`E:/out/clip.mp4`，可顺便改名）、目录（`E:/out`、`E:/out/`，没有扩展名也按目录处理）或相对路径（相对 MCP 进程的 cwd）；省略则写到 `DOWNLOAD_DIR`。文件落在 **MCP 服务端所在机器**，远程 ComfyUI 也一样。
`run_app` 只返回图片预览块和 `/view` 链接（视频只有链接），**不再返回 ComfyUI / MCP 服务端的文件路径**——需要本地文件就调 `download_output`，它返回的 `saved_to` 才是真实落盘路径。同一个任务里既有落盘文件又有临时预览图时，优先返回落盘文件（`download_output` 的顺序一致）。一个任务写了多个文件时（图里有多个保存节点，或一个保存节点一次写了多张），`run_app` 会按顺序列出**全部**产物的 `/view` 链接，并把**每一张**都作为图片块内联返回——内联的是压缩预览：PNG 在本机缩放后重编码（默认最长边 1024、总像素 ≤1.1MP、单张 ≤1.5MB，可用 `PREVIEW_*` 调整），`/view` 链接始终是全分辨率原图。`job_status` 的 `outputs` 带着同一套 `index`，`job_status(index)` 与 `download_output(index)` 都指这份扁平列表里的同一个文件（`job_status` 只内联该 index 的一张，避免反复轮询时重复放大 payload）。
**等待**：`run_app` 默认会阻塞到出结果；`wait_s: 0` 只入队并立刻返回 `prompt_id`。之后用 `job_status(prompt_id, wait_s)` 阻塞最多 N 秒，超时会返回 `timed_out: true` 和当前 `state`，再调一次即可接着等，不会靠猜客户端超时。
有图片/视频/音频/mask 输入的应用：先调用 `upload_file`（给本地文件路径），再把返回的 **ComfyUI 侧相对路径**（如 `mybatch/wall.png`）作为该输入参数的值传给 `run_app` —— ComfyUI 是从它的 input 目录读文件的，不是从 Windows 文件系统，所以 `E:/.../wall.png` 这种绝对路径解析不到。

## 原生应用是如何被读取的

一个 `.app.json` 把整张图包在单个 subgraph 里。本服务器从 `definitions.subgraphs[0].inputs[]` / `.outputs[]` 读取声明的输入输出（每个端口有 `label`、`type`，以及指向内部节点+控件的 `linkIds`）。然后把 subgraph 的 `nodes` + `links` 转换成 API 格式的 prompt：

> **纯线性 app**（前端「线性」布局）没有 subgraph：整张顶层图就是 app 本体，靠 `extra.linearMode: true` 和 `extra.linearData.inputs`（每条 `"<uuid>:<nodeId>:<socket>"` + 标签）声明所有暴露端口。这类 app 同样会被识别并走同一套顶层机制转换——所有激活的顶层节点都会被发出，端口值路由到对应节点的控件——因此能像子图 app 一样用 `run_app` 驱动。

- 从真实内部节点连出的 socket → `[String(nodeId), slot]`
- 从 inputNode 外壳（`-10`）连出、或未连接的 socket → 其 `widgets_values_named` 默认值
- 模型填的值 → 覆盖值（按端口声明类型做类型强转）
- 非 socket 的控件（如 KSampler 的 `control_after_generate`）→ 追加，使 prompt 完整
- **值为列表的控件**（如 `BranchNode` 的 `branch_names`，即以控件形式渲染的 `ARRAY`）→ `{"__value__": [...]}`：裸数组会被原生 API 当成 `[node_id, slot]` 连线并报 `bad_linked_input`
- 顶层保存节点（`SaveImage` / `SaveImageAdvanced` / `VHS_VideoCombine` / `SaveVideo` / `SaveAnimatedWEBM` …）也会被转换——原生 app 把它们留在子图外面，只转子图会导致视频 app 只落一堆 PNG 帧。只有该输出没有任何真实落点时才挂一个合成的 `SaveImage` / `SaveAnimatedWEBM`；`PreviewImage` 也算落点（作者本就不想持久化这份输出，它的临时文件仍可从 `/history` 下载）
- 文件名里的 `%date:yyyy-MM-dd%` 一类令牌会被展开（这是前端提交前做的，直连 API 不会）
- **嵌套子图引用**（`class_type` 是另一段 `definitions.subgraphs[]` 的 UUID）会被**内联展开**：内部节点以 `n<refId>_<id>` 键发出，`-10` 壳输入 socket 解析到引用节点自己的顶层输入链接（若是普通控件 socket 则取引用节点的 `widgets_values_named`），输出槽再映射回顶层消费者。引用节点本身绝不发送（API 无法执行 UUID）。凡是给内联 socket 供数的计算型顶层节点——`ComfySwitchNode`、`ResolutionSelector`、`BranchNode`，乃至间接的"供数者之供数者"——都作为真实节点转换，绝不压成字面值（否则开关节点会被压成 `true`，污染下游的 `NumberCalculator` 缩放倍率，进而让保存链整个失效）
- 媒体输入端口（`IMAGE` / `MASK` / `VIDEO` / `AUDIO`）传的是文件而不是字面值：路径写进子图引用节点上游的顶层加载器（`LoadImage`、`LoadVideo`、`LoadAudio` …）的文件名控件，内部消费者则连到该加载器的输出。端口没有外部加载器时合成一个 `LoadImage`；文件名永远不会被写进 `IMAGE` socket

**端口的真实值存在哪。** 在 app 模式下，暴露的输入端口的*已配置*值存放在 subgraph **引用节点**上——即那个 `type` 等于 subgraph id 的顶层节点——在其 `widgets_values_named` 里，以端口*名称*为键。内部节点（如 `UNETLoader`）保存的是模板的原始默认值，可能是过期的。本服务器从引用节点读取端口值，并把它们应用到该端口所填充的**每一个**内部节点+socket 上（作为预填的覆盖值），这样应用就能用用户真正设置的值运行——包括带子目录前缀的模型路径（例如 `models\my_model.safetensors`）。一个端口可以扇出到多个节点（比如一个"通道"字符串同时驱动两个 `BranchNode`），它们都会收到这个值；用户的 `run_app` 值同样会扇出叠加。媒体端口是例外：它的值是文件，会被路由到加载器的文件名控件，而不是内部 `IMAGE` socket。

因为转换发生在这里，同一个 `run_app` 无论 ComfyUI 是无头模式（`--front-end-version 0`，无 UI）还是跑着 Web 前端都能用——只碰核心 API。

## App 发现

app 直接来自 ComfyUI 服务器本身，走的是 Web 前端列出/打开工作流的那个 `/userdata` 接口：

- `GET /userdata?dir=workflows&recurse=true&full_info=true` 列出所有工作流，
- `GET /userdata/<整体 URL 编码的相对路径>` 取回文件内容。

列表会镜像到临时目录供转换器按文件读取，只有内容变化的文件才会重新下载。因为发现走 HTTP，MCP 不需要任何本地磁盘访问：远程 ComfyUI 也能用，而且你在 ComfyUI 里新增/修改 app 后，下一次调用工具就会看到，无需重启。

若服务器不提供 `/userdata`（旧版本），则回退到扫描本地 `<ComfyUI user>` 目录。

## 配置（环境变量）

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `COMFYUI_URL` | `http://127.0.0.1:8188` | MCP 服务端访问 ComfyUI 的地址，如 `https://gpu.example.com/comfy` |
| `COMFYUI_PUBLIC_URL` | 等于 `COMFYUI_URL` | 客户端访问 ComfyUI 的地址；仅当 MCP 主机能连、客户端连不上时（容器 / 反代 / 隧道）才需要设置，用于生成下载链接 |
| `WORKFLOWS_ROOT` | *(不设)* | 可选本地覆盖：从该目录读 `workflows/**/*.app.json` 代替服务器 API；普通情况不需要 |
| `RUN_TIMEOUT_S` | `300`（等待一次渲染的秒数） | 单次渲染等待上限 |
| `PREVIEW_MAX_SIDE` | `1024` | 内联预览图的最长边（px）；超过就缩放 |
| `PREVIEW_MAX_PIXELS` | `1100000` | 内联预览图的总像素上限（约 1.1MP），竖图/长图也不会超 |
| `PREVIEW_MAX_BYTES` | `1500000` | 单张预览 PNG 的字节上限；仍超标则继续缩小重编码 |
| `DOWNLOAD_DIR` | `<MCP 进程工作目录>/downloads` | `download_output` 未给 `dest` 时的落盘目录，可设成固定文件夹 |

> 旧写法 `COMFYUI_HOST` + `COMFYUI_PORT` 仍然兼容，但已被 `COMFYUI_URL` 取代。

## 客户端配置（Claude Code / 任意 MCP 客户端）

```json
{
  "command": "node",
  "args": ["C:/path/to/comfy-native-apps/comfy_native_apps.mjs"],
  "env": { "COMFYUI_URL": "http://127.0.0.1:8188" }
}
```

已作为服务器 `comfy-native-apps` 接入本工作区的 `.mcp.json`。

## 文件

- `comfy_native_apps.mjs` — MCP stdio 服务器（9 个工具，换行分隔的 JSON-RPC 2.0）
- `native_lib.mjs` — 工作流发现、应用加载、UI→API 转换、HTTP、队列
- `drive_safe.mjs` — 非破坏性端到端测试（list_apps + get_app_params + run_app + job_status）；设置 `TEST_APP` 为已安装的 app 名称后运行
- `assert_media.mjs` — 离线断言（无需 ComfyUI）：`node assert_media.mjs`

## 关于模型的说明

应用的默认模型名必须存在于目标机器上。如果某个应用用了未安装的模型构建，`run_app` 会返回 ComfyUI 的 `value_not_in_list` 错误并指明缺失的文件；把对应的 `*_name` 参数覆盖成一个已安装的模型即可。
