# dsh-image-router

多模态生成路由器：对外三个工具，对内每个工具各有一条「按优先级降级」的通道链。

| 工具 | 通道链 | 状态 |
|---|---|---|
| `generate_image` | 云 API（OpenAI 兼容）→ 千问办公 → 豆包 → WorkBuddy → ComfyUI | ✅ 千问办公 / 豆包实测出图 |
| `generate_video` | 千问办公 → 豆包 | ✅ 千问办公实测出视频链路 |
| `generate_audio` | 千问办公 → 豆包 | ✅ 千问办公支持音乐 |

产物目录：图片 `~/Pictures/dsh-image-router`、视频 `~/Videos/dsh-image-router`、音频 `~/Music/dsh-image-router`。

## 各通道能力矩阵

| 通道 | 图片 | 视频 | 音频 | 依赖 |
|---|---|---|---|---|
| `relay` 云 API | ✅ | ❌ | ❌ | 任意兼容 OpenAI `/images/generations` 的服务；要 baseUrl + apiKey |
| `qianwen` 千问办公 | ✅ | ✅ | ✅ | 千问办公已登录；插件会带调试口重启它 |
| `doubao` 豆包 | ✅ | ✅ | ✅ | 豆包已登录；插件会带调试口重启它 |
| `workbuddy` | ✅ | ❌ | ❌ | WorkBuddy；**按积分计费** |
| `comfyui` | ✅ | ❌ | ❌ | 本地 ComfyUI 在 8188 |

> Qoder 通道已移除：它内置的 VideoGen 是按量计费且提交后不可取消，用户已决定不使用该路线。

## relay 通道（OpenAI 兼容）

插件不绑定任何具体服务商。填好地址和密钥就能出图：

```json
// <插件目录>/relay.config.json
{
  "baseUrl": "https://你的服务商/v1",
  "apiKey": "sk-...",
  "model": "你的模型名"
}
```

解析顺序（第一个有 apiKey 的生效）：

1. `cordis.patch.yml` 里的 `relay.baseUrl / apiKey / model`
2. 插件目录下的 `relay.config.json`（本地私有，不进仓库）
3. 环境变量 `GPT_IMAGE_BASE_URL / GPT_IMAGE_API_KEY / GPT_IMAGE_MODEL`
4. 从 cwd 逐级向上 `secrets/.env.agent.local`
5. `~/.qoder/secrets/image-gen.env`

密钥只在内存流转，不写日志、不进返回值。

## 千问办公通道（CDP）

千问办公内置 `qwenwork_router`（服务端托管能力，覆盖 Qwen Image、Seedance、Music 等），
但**没有对外 HTTP API**，所以接入方式与豆包相同：附着调试口 → 注入提示词 → 点发送 → 从 agent 工作区收产物。

- 默认调试口 **19226**。可执行文件自动找：config.exe → 运行中进程的 ExecutablePath → 扫安装目录取最新版本目录。
- 没调试口时用 **WMI**（`Win32_Process.Create`）拉起。不能用 `spawn({detached})`——在 DSH 这类受管进程下会被连带回收。
- 交互选择器：`button[aria-label="新任务"]` → `[contenteditable="true"]` 注入 → `button[aria-label="发送消息"]`。
- **产物落盘**：`%USERPROFILE%\.qwenworkcn\workspace\<YYYY-MM-DD>\<chatId>\outputs\<文件名>`。
  每次新任务换 chatId，所以用「发送前 / 发送后」集合差集取新文件最可靠。
- 实测：1024×1024 单张约 2 分 40 秒，产物约 2 MB。

## 豆包通道（CDP）

- 默认端口 **19222**。
- 生图前必须先选中内置「即梦」插件（`ensureJimeng`），否则会退化成文本模型、白等超时。
- 提示词末尾必须附 `MANDATE`（不要反问、缺的参数自行设定），否则它会先反问一堆问题。
- 产物在 `~/DoubaoWork/chats/<日期>/<会话>/`；超时后从聊天页 `<img>` 兜底抓取。
- ⚠️ 它写的是 **JPEG 字节但文件名 .png**，所以一律按 magic bytes 判类型。

## WorkBuddy 通道（CDP）

- 默认端口 **19224**。
- 启动有硬约束：必须经 `explorer.exe` 打开带调试口的 `.lnk`，直接拉起会秒退。
- `execCommand` 对它无效，必须用 CDP 原生 `Input.insertText`。
- 结果以 `blob:` URL 挂在 DOM 上，要在页面内 `fetch` 再分块 base64 传出。
- ⚠️ **按积分计费**，单张约 5–10 积分。额度不足时上游返回 429——这是额度问题，不是链路坏了。

## ComfyUI 通道

- 默认 `http://127.0.0.1:8188`，`POST /prompt` → `GET /history/<id>` → `GET /view`。
- 工作流默认 `D:/Comfy-Desktop/ComfyUI-Batch/workflows/z-image-turbo-batch-api.json`，只替换正向提示词与宽高。

## 一个反复出现的坑：别信扩展名

豆包会把 JPEG 字节写成 `.png`。附件服务按声明类型校验，不匹配就整个拒收
（`Declared image type does not match its bytes`）。所以 `sniffImageType()` 一律按 magic bytes 判类型。

## 改代码之后

插件是 `link:` 进 profile 的（junction），改文件即改源码。
但**运行中的宿主会缓存 ESM 模块**（HMR 的 `root: []` 不监听模块文件），
所以改完要**重启 DSH** 才生效。

## 文件

```
package.json            声明 dsh.bundle + peer 依赖
cordis.patch.yml        bundle 层：一个 row，带 orders 与各通道 config
relay.config.json       本地凭据（baseUrl / apiKey / model），不进仓库
lib/index.js            三个工具 + 路由器 + sniffImageType
lib/relay.mjs           通道：OpenAI 兼容云 API
lib/qianwen-cdp.mjs     通道：千问办公（CDP，图/视频/音频）
lib/doubao-cdp.mjs      通道：豆包（CDP，图/视频/音频）
lib/workbuddy-cdp.mjs   通道：WorkBuddy（CDP）
lib/comfyui.mjs         通道：本地 ComfyUI
```

## 与技能的关系

`~/.dsh/skills/image-router/` 是同一套通道实现的**技能封装**，可上架到千问办公 / WorkBuddy / Qoder 的技能市场。
它比插件多一层**宿主探测**（`scripts/detect-host.mjs`）：在哪个平台的壳里就用谁的内置能力，绝不自己调自己。
