# dsh-image-router

多平台生图 / 视频 / 音频路由器。**一家服务一个文件，装卸只改文件名。**

被 OpenAI 兼容中转站、Google Gemini、火山方舟、阿里百炼、可灵、千问办公、豆包、WorkBuddy、本地 ComfyUI 九类能力统一成一个入口，
对外提供三个工具：`generate_image` / `generate_video` / `generate_audio`。

## 能力矩阵

| Provider | 图片 | 视频 | 音频 | 鉴权 | 计费 |
|---|:--:|:--:|:--:|---|---|
| `openai-images` | ✅ | | | Bearer / api-key | 按张 |
| `gemini` | ✅ | ✅ | ✅ | `x-goog-api-key` | 按张 / 按秒 |
| `volcengine` | | ✅ | | Bearer | 按秒 |
| `volcengine-tts` | | | ✅ | `Bearer;token` + appid | 按秒 |
| `dashscope` | | ✅ | | Bearer + `X-DashScope-Async` | 按秒 |
| `dashscope-tts` | | | ✅ | Bearer | 按秒 |
| `kling` | | ✅ | | ak/sk 签 JWT | 按秒 |
| `qianwen` | ✅ | ✅ | ✅ | 本机客户端 | 免费 |
| `doubao` | ✅ | ✅ | ✅ | 本机客户端 | 免费 |
| `workbuddy` | ✅ | | | 本机客户端 | 积分 |
| `comfyui` | ✅ | ✅ | | 本地服务 | 免费 |

图片走 OpenAI 协议的 5 家（含 Azure、兼容模式、中转）自动识别；视频四家各有参数约束，路由会自动映射。

## 快速开始

### 命令行

```bash
# 体检：平台、能力档位、各通道就绪状态、缺什么
node scripts/imagegen.mjs --doctor

# 出图
node scripts/imagegen.mjs --kind image --prompt "主体 + 细节 + 风格 + 光影 + 构图"

# 视频（首帧图生视频）
node scripts/imagegen.mjs --kind video --prompt "海浪拍打礁石" --first-frame cover.png --duration 8

# 音频
node scripts/imagegen.mjs --kind audio --prompt "欢迎使用本系统" --voice Kore

# 批量（CSV 第一列 prompt，可选 size/count/style 列）
node scripts/imagegen.mjs --jobs 文案.csv --concurrency 2 --budget 30
```

### DSH 会话内

装上插件后直接用工具：`generate_image` / `generate_video` / `generate_audio`。

## 凭据

云 API 只认协议、不认厂商。填进 `relay.config.json` 或环境变量即可：

```json
{ "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-…", "model": "gpt-image-1" }
```

可灵额外需要 `accessKey` + `secretKey`（签 JWT）；火山语音需要 `appKey`（appid）+ `apiKey`。
凭据解析顺序：插件配置 → `relay.config.json` → 环境变量 → `secrets/.env.agent.local` → `~/.qoder/secrets/image-gen.env`。
密钥只在内存流转，不进日志、不进返回值。

## 架构

```
adapters/          对外形态（DSH 工具 / CLI）
   ↓
index.mjs          统一门面，adapter 只依赖这里
   ↓
core/
  contract.mjs     Provider 契约 + 错误分类
  registry.mjs     自动发现 providers/
  router.mjs       试通道、降级、记账
  policy.mjs       选路策略（省钱 / 质量 / 跳过宿主）
   ↓
providers/         一家一个文件，符合契约即插即用
features/          与通道无关的能力（14 个）
```

详见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 装卸一家能力

```bash
cp mycloud.mjs lib/providers/        # 装上
node scripts/imagegen.mjs --disable mycloud   # 停用（改后缀，代码还在）
node scripts/imagegen.mjs --enable mycloud    # 启用
rm lib/providers/mycloud.mjs         # 卸载
node scripts/imagegen.mjs --providers # 看现状
```

新增一家只需导出符合契约的对象，不改路由、不改注册。写法见 [docs/EXTENDING.md](docs/EXTENDING.md)。

## 特性

- **宿主感知**：在千问办公 / 豆包 / Qoder / WorkBuddy 里跑时用宿主自身能力，不走 CDP 回头调它自己
- **硬件闸门**：读实际显存判断本地能跑哪个模型，跑不动的不推荐
- **标记改图**：用户在图上圈出要改的位置，解析成坐标 + 标记图一起交给模型
- **文字验收**：中文海报生成后用系统 OCR 逐字比对，抓错别字和乱码
- **视频后期**：拼接、转场、字幕、配乐、改比例（ffmpeg）
- **成本控制**：跑前算总价，超预算自动停
- **交付规范**：15 个尺寸预设（公众号首图 / A3 印刷 / 小红书…），按规范命名落盘
- **批量一致性**：并发、断点续跑、统一风格前缀 + 参考图 + 种子
- **缓存**：同样请求不重复计费

## 自检

```bash
node selftest.mjs
```

检查模块可加载、Provider 契约完整、无裸硬编码路径、无 ESM 里的 `require`、不依赖可能为空的环境变量。上架前必须全绿。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 分层、数据流、目录约定 |
| [docs/EXTENDING.md](docs/EXTENDING.md) | 新增能力 / 新增产物类型 / 上架打包 |
| [docs/SKILL-PACKAGING.md](docs/SKILL-PACKAGING.md) | 打包成技能包、各平台市场清单字段 |

## 许可

MIT
