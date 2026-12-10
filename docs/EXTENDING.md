# 扩展指南

## 加一家新服务（三步）

**第一步：写一个 provider 文件** `lib/providers/mycloud.mjs`

```js
import { detectProvider } from '../relay-providers.mjs'

export default {
  id: 'mycloud',
  label: '我的云服务',
  kinds: ['image', 'video'],          // 支持哪几类产物
  authFields: ['baseUrl', 'apiKey'],  // 需要哪些凭据
  remote: true,                       // true=走网络计费

  // 返回 0~100 的匹配分；0 表示「这批凭据不是我的」
  match({ cred, config }) {
    if (/mycloud\.com/.test(cred.baseUrl || '')) return 95
    return 0
  },

  // 声明每单位成本（元），router 负责记账和刹车
  estimate({ kind, count = 1, duration = 5 }) {
    const unit = { image: 0.2, video: 0.8 }[kind] || 0
    const n = kind === 'image' ? count : duration
    return { cost: +(unit * n).toFixed(4), detail: n + ' × ' + unit + ' 元' }
  },

  // 真正干活：从 ctx 取参数，落盘，返回 files
  async run(ctx) {
    const { prompt, kind, dir, cred, writeFile, join, log, signal } = ctx
    log('调用 mycloud…')
    const res = await fetch(cred.baseUrl + '/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + cred.apiKey },
      body: JSON.stringify({ prompt, kind }),
      signal,
    })
    const text = await res.text()
    if (!res.ok) throw new Error('HTTP ' + res.status + '：' + text.slice(0, 200))

    const data = JSON.parse(text)
    const bytes = Buffer.from(data.b64, 'base64')
    const path = join(dir, 'mycloud-' + Date.now() + '.png')
    writeFile(path, bytes)
    return { files: [{ path, bytes: bytes.length, format: 'png' }], meta: { model: data.model } }
  },
}
```

**第二步：跑一遍注册校验**

```bash
node -e "import('./lib/core/registry.mjs').then(async r => console.log(await r.capabilities()))"
```

契约不合格会当场报错，指出是哪个文件缺哪个字段 —— 不会拖垮其他 provider。

**第三步：把它加进策略**（可选）`lib/core/policy.mjs` 的 `ORDERS` 里，
决定它在哪类产物中排第几。

完事。不需要改 router、CLI、DSH 插件注册。

## 装卸一家能力（最简单的做法）

```bash
# 装上：往 providers/ 放一个文件，重启即生效
cp mycloud.mjs lib/providers/

# 临时停用：改个后缀，重启即消失（代码还在）
imagegen --disable mycloud

# 再启用
imagegen --enable mycloud

# 彻底卸载
rm lib/providers/mycloud.mjs

# 看现在有哪些、哪些停了
imagegen --providers
```

技能侧（`skills/image-router/scripts/`）那份是生成的副本，改动请只改插件 `lib/`，然后：

```bash
node build-skill.mjs
```

## 加一个与通道无关的能力

放 `lib/features/`，然后在 `lib/index.mjs` 里导出。
如果 CLI 要用，在 `skills/image-router/imagegen-cli.mjs` 加参数。

## 规则（违反会导致难维护）

| 规则 | 原因 |
|---|---|
| provider 之间不互相 import | 否则降级链会变成依赖网 |
| 不在 provider 里记账 | 记账只由 router 做，避免漏记/重记 |
| 不抛裸字符串错误 | 必须 `throw new Error(...)`，router 靠 message 分类 |
| 密钥不进日志 | 只打长度或前后缀 |
| 路径用 `join()` | 跨平台 |
| 探测失败返回 null 不抛错 | 让上层决定怎么说 |
| 能力模块不 import provider | features 必须能被任何通道复用 |

## 新增产物类型（比如 3D 模型）

1. `core/contract.mjs` 的 `KINDS` 加 `'model'`
2. 相关 provider 的 `kinds` 加 `'model'`
3. `core/policy.mjs` 的 `ORDERS` 加一条
4. features/presets 加尺寸预设、features/cost 加价格

## 上架打包

```bash
node build-skill.mjs                # 同步到 ~/.dsh/skills/image-router
node build-skill.mjs --out ./dist   # 打成独立技能包
```

源码只有一份（`lib/`），技能包是生成物。**不要再手工复制文件**——之前就是这么分叉的。
