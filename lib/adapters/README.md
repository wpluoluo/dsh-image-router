# adapters —— 对外形态层

同一套内核，用不同方式暴露出去：

| adapter | 位置 | 用途 |
|---|---|---|
| DSH 插件工具 | `lib/index.js` | 会话里调用 `generate_image` / `generate_video` / `generate_audio` |
| 命令行 | `skills/image-router/imagegen-cli.mjs` | 任何 agent、任何 shell 调用 `imagegen` |

**约定**：adapter 只依赖 `lib/index.mjs` 这个门面，不直接 import core/ 或 providers/ 里的文件。
以后要加 MCP server、HTTP 服务、微信机器人，都在这里加一个文件，内核不动。
