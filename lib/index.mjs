/**
 * image-router 统一入口。
 *
 * 分四层，改哪层都不影响别的层：
 *   core/contract.mjs   插座标准（Provider 契约 + 错误分类）
 *   core/registry.mjs   自动发现 providers/
 *   core/router.mjs     试通道、降级、记账、报错
 *   core/policy.mjs     选路策略（什么场景优先谁）
 *   providers/          每家服务一个文件，符合契约即可被自动加载
 *   features/           与通道无关的能力（标记解析、批量、成本、尺寸、意图拆解、硬件探测、宿主探测）
 *
 * 对外只暴露这里，adapter（DSH 插件 / CLI / 未来的 MCP）都从这儿取。
 */
export { loadProviders, selectProviders, getProvider, capabilities, PROVIDERS_DIR } from './core/registry.mjs'
export { runRoute, resolveCredential } from './core/router.mjs'
export { KINDS, ERRORS, classifyError, explainError, assertProvider } from './core/contract.mjs'
export { ORDERS, orderFor, preferenceFromText } from './core/policy.mjs'
export { probeHardware } from './features/probe-hardware.mjs'
export { detectHost } from './features/detect-host.mjs'
export { decodeImage, findMarkers, describeBox, buildMarkerInstruction } from './features/marker-parse.mjs'
export { estimateCost, estimatePlan, Budget, FREE_CHANNELS } from './features/cost.mjs'
export { resolvePreset, toModelSize, buildFileName, buildTextPosterPrompt, TEXT_POSTER_NEGATIVE } from './features/presets.mjs'
export { planTask, detectIntent } from './features/plan.mjs'
export { loadJobs, runBatch } from './features/batch.mjs'
