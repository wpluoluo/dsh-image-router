# 架构

## 一句话

**实现是插件，路由是内核，策略是配置。** 加一家服务只加一个文件，改选路不碰实现。

## 四层

```
adapters/            对外形态：DSH 插件工具、CLI，以后可以是 MCP / HTTP
   ↓ 只依赖 index.mjs
index.mjs            统一门面（34 个导出），adapter 不直接 import 内部文件
   ↓
core/                内核，与具体服务无关
  contract.mjs       Provider 契约（JSDoc 类型）+ assertProvider + 错误分类
  registry.mjs       自动发现 providers/*.mjs，校验契约，按 match 打分
  router.mjs         按顺序试通道、降级、记账、错误归类
  policy.mjs         选路策略（省钱优先 / 质量优先 / 跳过宿主自己）
   ↓
providers/           一家服务一个文件，符合契约即插即用（9 个）
features/            与通道无关的能力（8 个）
```

## 数据流

```
用户一句话
  → features/plan.mjs        拆成任务清单（图/视频/音频）
  → core/policy.mjs          定优先级（省钱？质量？跳过宿主？）
  → features/cost.mjs        先算账，超预算直接停
  → core/registry.mjs        找出能干的 provider，按 match 排序
  → core/router.mjs          逐个试，记录每次结果
  → providers/<某家>.mjs     真正调用
  → features/presets.mjs     按交付规范命名落盘
  → 统一返回 { files, channel, attempts, cost }
```

## 插件化：自由装卸（不搞 npm 包那套）

一家服务 = `lib/providers/` 下的一个文件。**装卸就是改文件名，源码一行不用动。**

| 动作 | 怎么做 |
|---|---|
| 装上 | 把 `<id>.mjs` 放进 `lib/providers/`（或运行 `imagegen --enable <id>`） |
| 停用 | 改名为 `<id>.mjs.off`（或 `imagegen --disable <id>`） |
| 彻底卸载 | 删掉文件 |
| 看现状 | `imagegen --providers` |

规则只有一条：文件必须导出符合 `core/contract.mjs` 契约的对象。

```js
export default {
  id: 'mycloud',
  label: '我的云',
  kinds: ['image'],
  match({ cred }) { return /mycloud/.test(cred.baseUrl || '') ? 90 : 0 },
  estimate({ count = 1 }) { return { cost: 0.2 * count } },
  async run(ctx) { /* 出图，返回 { files } */ },
}
```

停止的文件不加载、不报错、不影响其他能力；坏文件只记问题，内核照常跑。

## 关键约定

- **provider 之间不互相调用**，公共逻辑放 features/ 或 relay-providers.mjs。
- **router 不认识任何具体服务**，它只知道 provider 有 `kinds / match / run`。
- **错误必须分类**（`core/contract.mjs` 的 `classifyError`），上层按类型给不同话术，禁止只抛"失败"。
- **providers 里不做成本计算**，成本由 provider 的 `estimate` 声明，记账由 router 统一做。

## 目录

```
dsh-image-router/
├─ lib/
│  ├─ index.mjs              统一入口
│  ├─ index.js               DSH 插件注册（adapter）
│  ├─ core/                  contract / registry / router / policy
│  ├─ providers/             9 家服务，一家一个文件
│  ├─ features/              标记解析、批量、成本、尺寸、意图、硬件、宿主、平台
│  ├─ relay.mjs              云 API 的具体实现（OpenAI/Gemini/Veo/TTS）
│  ├─ relay-providers.mjs    火山 / 百炼 / 可灵
│  ├─ qianwen-cdp.mjs 等     CDP 客户端通道实现
│  └─ docs/
├─ build-skill.mjs           把 lib 打成自包含技能包（单源，杜绝手抄分叉）
└─ cordis.patch.yml          DSH bundle 配置
```
