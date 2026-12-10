# 打包成技能包

本项目同时以两种形态交付：**DSH 插件**（会话内工具）和**技能包**（可上架各平台技能市场）。
源码只有一份（`lib/`），技能包是生成物。

## 生成

```bash
node build-skill.mjs                  # 同步到 ~/.dsh/skills/image-router
node build-skill.mjs --out ./dist     # 输出独立包（上架用）
```

生成内容：

```
dist/
├─ SKILL.md              技能入口（含宿主判断流程）
├─ scripts/
│  ├─ imagegen.mjs       CLI 入口
│  ├─ core/ providers/ features/   与插件同一份源码
│  ├─ relay.mjs 等       通道实现
│  └─ relay.config.json  凭据模板（上架时排除）
├─ references/           宿主信号、通道细节、契约、可移植规范
└─ packaging/            各市场清单条目
```

**不要手工复制文件到技能目录** —— 之前就是这么分叉的，改一边忘另一边。

## 各平台清单字段

### 千问办公

`packaging/qianwen-market-entry.json`

| 字段 | 说明 |
|---|---|
| `skill_id` | 市场内唯一 ID |
| `skill_name` / `skill_name_cn` | 英文名 / 中文名 |
| `description` / `description_cn` | 双语描述（含触发词） |
| `version` | 语义化版本 |
| `tags` | `OfficialSelection` 为官方精选，社区上架去掉 |
| `category` | 取 `content-creation` |
| `icon_url` | 图标地址，可留空 |

内置技能才需要 `.builtin-release.json`（`{version, sha256}`，sha256 是 SKILL.md 的哈希），社区安装不需要。

### WorkBuddy

`packaging/workbuddy-market-entry.json`，对应 `~/.workbuddy/.skill-list-cache.json` 的条目结构：
`name / slug / version / description / source / type / marketplaceSource / filePath / overrideKey`。
`marketplaceSource` 取 `skillhub`。

### Qoder

只认 `SKILL.md` 的 frontmatter（`name` + `description`）+ `scripts/`。description 要把触发词写全，否则不会被自动唤起。

### 豆包

没有公开的技能市场规范，能力通过对话触发。技能包在豆包壳里走 `host-builtin` 分支，直接用豆包自身生成能力。

## 上架前检查

1. `node selftest.mjs` 全绿
2. `node scripts/imagegen.mjs --doctor` 在目标机器上能正常输出
3. `relay.config.json` 未被打包（含用户密钥）
