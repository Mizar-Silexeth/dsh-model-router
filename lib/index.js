/**
 * dsh-model-router host half.
 *
 * 模型调用统一走 DSH 官方 `subagent` / `ctx.llm`。本插件默认只注册：
 *   - agent_dispatch        外部编码 Agent CLI 调度
 *   - model_ledger          历史直调账本
 *
 * 旧 model_dispatch / model_route_plan / model_catalog_manage 仅作为显式
 * 兼容或管理开关保留；model_dispatch 开启后也走官方 subagent runtime。
 *
 * 零外部依赖（node builtins + 同包 lib/*），与 local-guard 同款约束：
 * 裸 link: 安装无自身 node_modules，不得 import @deepseek-ai/*。
 * 工具定义手写 JSON Schema 子集。
 */

import path from 'node:path'
import os from 'node:os'
import { loadCatalog, loadAgents, overridesPath, writeJsonAtomic, readJsonSafe, platformCachePath } from './catalog.js'
import { routePlan, explainChoice, resolveTaskProfile, TASK_PROFILES } from './router.js'
import { agentCliExec } from './dispatcher.js'
import { recordCall, summarize } from './ledger.js'

export const name = 'dsh-model-router'
export const inject = ['systemPrompt', 'tools']

function toJsonSchema(spec) {
  const properties = {}
  const required = []
  for (const [key, meta] of Object.entries(spec || {})) {
    const prop = { type: meta.type }
    if (Array.isArray(meta.enum)) prop.enum = meta.enum
    if (meta.description) prop.description = meta.description
    if (meta.items) prop.items = { type: meta.items }
    properties[key] = prop
    if (meta.required) required.push(key)
  }
  return { type: 'object', properties, required, additionalProperties: false }
}

const textTool = ({ name, description, parameters, execute }) => ({
  name,
  description,
  parameters: toJsonSchema(parameters || {}),
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: { ok: { type: 'boolean' }, text: { type: 'string' }, error: { type: 'string' } },
    },
    render: (_args, value) => [{ type: 'text', text: (value && (value.text || value.error)) || '(empty)' }],
  },
  async execute(args, exec) {
    try {
      return await execute(args, exec)
    } catch (e) {
      return { ok: false, text: '', error: `[model-router] ${e && e.message ? e.message : String(e)}` }
    }
  },
})

export function apply(ctx, config = {}) {
  const home = path.resolve(config.home || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'))
  const register = (tool) => ctx.effect(() => ctx.tools.register(tool), `model-router: ${tool.name}`)

  // Canonical model calls belong to DSH's official `subagent` tool and `ctx.llm`
  // route registry. The old direct-catalog tools stay available only as explicit
  // compatibility/admin switches; default production exposes no second model universe.
  const enableModelDispatch = config.enableModelDispatch === true
  const enableRoutePlan = config.enableRoutePlan === true
  const enableCatalogManage = config.enableCatalogManage === true
  const enableLedger = config.enableLedger !== false
  const enableAgentDispatch = config.enableAgentDispatch !== false

  /* ── 系统提示词：**已删除**（2026-11-19，用户明确指令）────────────────────
   *
   * 原先这里注册 `model-router:policy` 段（order 210，317 字符），内容是一段
   * 「主动考虑跨模型协作」的行为说明。
   *
   * 删除理由（两条，都成立）：
   *   ① 用户判断它没用：真正要调度时看的是工具描述本身（model_route_plan /
   *      model_dispatch / model_ledger / model_catalog_manage 四个工具自带
   *      description，已经把这套流程讲清楚了），这段 system 文本是重复的。
   *   ② 它是**中途插入的一段**（order 210，夹在 persona(0) 与
   *      context:file-reference(900) 之间）。段一出现/消失/移位，后面整段
   *      system 全部重排 → 前缀缓存整段击穿。它此前只靠
   *      prompt-injector 的停用清单压着，而那是**运行时可变的配置**，
   *      不是结构性保证。
   *
   * 工具本身一个不动：四个 model_* 工具照常注册。
   */

  /* ── model_route_plan (legacy/admin opt-in) ───────────────────────────── */
  if (enableRoutePlan) {
  register(textTool({
    name: 'model_route_plan',
    description: '给出任务画像，返回跨平台模型候选排序（能力门槛过滤 → Pareto 非支配集 → 偏好排序），每项含实时价格、峰谷状态、置信度与理由。用于决定子任务交给哪个模型/平台最划算。',
    parameters: {
      task: { type: 'string', required: true, description: '任务一句话描述（仅用于展示与上下文）' },
      code: { type: 'number', description: '编程能力权重 0-1' },
      reasoning: { type: 'number', description: '推理能力权重 0-1' },
      writing: { type: 'number', description: '写作能力权重 0-1' },
      knowledge: { type: 'number', description: '知识面权重 0-1' },
      multimodal: { type: 'number', description: '图像/视频理解权重 0-1' },
      speed: { type: 'number', description: '响应速度权重 0-1' },
      minQuality: { type: 'number', description: '质量门槛 0-100，默认 70' },
      profile: { type: 'string', enum: Object.keys(TASK_PROFILES), description: '任务画像预设（未填六维权重的兜底）：code/reasoning/writing/knowledge/multimodal/chat/general。也可不填，由任务文本自动分类' },
      contextTokens: { type: 'number', description: '预计输入 tokens（用于过滤上下文不足的模型）' },
      outputTokens: { type: 'number', description: '预计需要输出 tokens（过滤输出上限不足的模型）' },
      needsImage: { type: 'boolean', description: '任务是否需要图像输入' },
      needsThinking: { type: 'boolean', description: '是否必须支持深度思考' },
      preference: { type: 'string', enum: ['balanced', 'quality', 'cost'], description: '排序偏好：balanced=性价比(默认) quality=质量优先 cost=成本优先' },
      limit: { type: 'number', description: '返回前 N 个候选，默认 8' },
    },
    async execute(args) {
      const catalog = loadCatalog(home)
      const explicitDims = {}
      for (const d of ['code', 'reasoning', 'writing', 'knowledge', 'multimodal', 'speed']) {
        if (typeof args[d] === 'number' && args[d] > 0) explicitDims[d] = args[d]
      }
      const resolved = resolveTaskProfile(
        { dims: Object.keys(explicitDims).length ? explicitDims : null, text: args.task, profile: args.profile },
        { task: args.task },
      )
      const task = {
        dims: resolved.dims,
        _profileSource: resolved.source,
        _profileMatched: resolved.matched || [],
        minQuality: typeof args.minQuality === 'number' ? args.minQuality : undefined,
        contextTokens: args.contextTokens || undefined,
        outputTokens: args.outputTokens || undefined,
        needsImage: args.needsImage === true,
        needsThinking: args.needsThinking === true,
      }
      const plan = routePlan(catalog, task, { preference: args.preference || 'balanced' })
      const limit = Math.max(1, Number(args.limit) || 8)
      const src = task._profileSource
      const matchedNote = task._profileMatched && task._profileMatched.length
        ? '（依据: ' + task._profileMatched.map(([k, n]) => `${k}×${n}`).join(', ') + '）'
        : ''
      const srcNote = src === 'explicit' ? '调用方显式声明六维权重的任务画像' : src.startsWith('profile:') ? `使用画像预设 ${src.slice(8)}` : src.startsWith('auto:') ? `按任务文本自动分类 → ${src.slice(5)}${matchedNote}` : '未提供画像信息，使用通用画像（建议填写权重或 profile 以提升路由精度）'
      const lines = [`任务: ${args.task}`, `任务画像: ${srcNote}`, `排序偏好: ${plan.meta.preference}｜${plan.meta.currencyNote}`, '']
      plan.ranked.slice(0, limit).forEach((c, i) => {
        lines.push(`${i + 1}. ${c.modelId} @ ${c.platformName} (平台模型ID: ${c.modelIdOnPlatform})`)
        lines.push(`   ${explainChoice(c)}`)
      })
      if (plan.ranked.length === 0) lines.push('(无满足门槛且有报价的候选——放宽 minQuality 或检查目录)')
      if (plan.unknownPrice.length > 0) {
        lines.push('', '以下候选暂无核实报价（如需使用请先补价）:')
        plan.unknownPrice.slice(0, 5).forEach((c) => lines.push(`- ${c.modelId} @ ${c.platformName}${c.note ? ' — ' + c.note : ''}`))
      }
      lines.push('', `方法论: ${plan.meta.methodology}`)
      return { ok: true, text: lines.join('\n') }
    },
  }))
  }

  /* ── model_dispatch (compatibility opt-in; official subagent is canonical) ─ */
  if (enableModelDispatch) {
  register(textTool({
    name: 'model_dispatch',
    description: 'Compatibility wrapper around the official DSH subagent runtime. Prefer the subagent tool for all model calls. Disabled by default so agents have one canonical route.',
    parameters: {
      platform: { type: 'string', required: true, description: 'Registered DSH provider id, such as tokenrhythm or deepseek-official.' },
      model: { type: 'string', required: true, description: 'Exact model id within that provider.' },
      prompt: { type: 'string', description: 'User message content (use this or messages).' },
      system: { type: 'string', description: 'Optional system instruction prepended to the child prompt.' },
      messages: { type: 'string', description: 'OpenAI messages JSON array string; serialized into one self-contained child prompt.' },
      maxTokens: { type: 'number', description: 'Maximum output tokens forwarded through agentOptions.' },
      temperature: { type: 'number', description: 'Unsupported by the unified subagent route; rejected instead of silently dropped.' },
      thinking: { type: 'string', enum: ['auto', 'off', 'on'], description: 'auto omits an explicit effort; off maps to low; on maps to high. The live adapter validates support.' },
      timeoutMs: { type: 'number', description: 'Compatibility timeout; translated into the child activation signal.' },
    },
    async execute(args, exec) {
      if (exec?.agent === undefined) throw new Error('model_dispatch requires a calling agent')
      if (args.temperature !== undefined) throw new Error('temperature is not supported by the unified subagent dispatch route')
      const subagents = typeof ctx.get === 'function' ? ctx.get('subagents') : ctx.subagents
      if (subagents === undefined) throw new Error('model_dispatch requires the official subagents service')

      let prompt = ''
      if (args.messages) {
        let messages
        try { messages = JSON.parse(args.messages) } catch { throw new Error('messages is not valid JSON') }
        if (!Array.isArray(messages)) throw new Error('messages must be a JSON array')
        prompt = messages.map((message) => {
          const role = typeof message?.role === 'string' ? message.role : 'user'
          const content = typeof message?.content === 'string' ? message.content : JSON.stringify(message?.content ?? '')
          return `${role}:\n${content}`
        }).join('\n\n')
      } else if (args.prompt) {
        prompt = args.prompt
      } else {
        throw new Error('prompt or messages is required')
      }
      if (args.system) prompt = `system:\n${args.system}\n\n${prompt}`

      const agentOptions = { provider: args.platform, model: args.model }
      if (args.maxTokens !== undefined) agentOptions.maxTokens = args.maxTokens
      if (args.thinking === 'off') agentOptions.reasoningEffort = 'low'
      if (args.thinking === 'on') agentOptions.reasoningEffort = 'high'

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error('model_dispatch timeout')), args.timeoutMs || 180000)
      const signal = AbortSignal.any([exec.signal, controller.signal])
      const started = Date.now()
      let activation
      let result
      let cleanupWarning = ''
      try {
        activation = await subagents.startActivation({
          provider: 'spawn',
          label: 'model-dispatch',
          prompt: [{ type: 'text', text: prompt }],
          parent: exec.agent,
          agentOptions,
          signal,
          delivery: 'caller',
        })
        result = await activation.result
      } finally {
        clearTimeout(timer)
        if (activation !== undefined) {
          let cleanupTimer
          try {
            await Promise.race([
              Promise.resolve().then(() => activation.dispose()),
              new Promise((_, reject) => { cleanupTimer = setTimeout(() => reject(new Error('activation cleanup timeout')), 5000) }),
            ])
          } catch (error) {
            cleanupWarning = `\n\nwarning: ${String(error?.message ?? error)}`
          } finally {
            clearTimeout(cleanupTimer)
          }
        }
      }
      if (result.stopReason !== 'completed') {
        throw new Error(`model_dispatch child stopped: ${result.stopReason}${result.diagnostic ? ` (${result.diagnostic})` : ''}`)
      }

      const text = (result.output || []).map((block) => block?.type === 'text' ? block.text : JSON.stringify(block)).join('\n')
      let ledgerWarning = ''
      try {
        const catalog = loadCatalog(home)
        const canonical = (catalog.models || []).find((model) => {
          const price = model.prices && model.prices[args.platform]
          return price && (price.modelId === args.model || model.id === args.model)
        })
        recordCall(home, {
          kind: 'model',
          platform: args.platform,
          modelId: canonical ? canonical.id : args.model,
          modelIdOnPlatform: args.model,
          promptTokens: null,
          completionTokens: null,
          cachedPromptTokens: null,
          cost: null,
          currency: canonical?.prices?.[args.platform] ? catalog.platforms[args.platform]?.currency || null : null,
          priceConfidence: 'unknown',
          note: `official subagent compatibility dispatch ${Date.now() - started}ms`,
        })
      } catch (error) {
        ledgerWarning = `\n\nwarning: ledger write failed: ${String(error?.message ?? error)}`
      }
      return { ok: true, text: `${text || '(空响应)'}\n\n---\ntokens: unavailable from SubagentResult｜route: official subagent${cleanupWarning}${ledgerWarning}` }

    },
  }))
  }

  /* ── agent_dispatch（通用外部 Agent CLI 调度）───────────────────────── */
  if (enableAgentDispatch) {
  register(textTool({
    name: 'agent_dispatch',
    description: '派外部编码代理 CLI 非交互执行独立任务（编程/探索/审查）。CLI 注册表出厂含 codex/opencode/claude-code；可在插件配置的 agents 注册表中增改。返回最终消息、事件统计与 token 用量。',
    parameters: {
      task: { type: 'string', required: true, description: '给 agent 的完整任务指令（自包含：它看不到本会话上下文）' },
      agent: { type: 'string', description: 'agent 名（默认 codex）。已注册项由插件 agents registry 决定。' },
      cwd: { type: 'string', description: '工作目录（默认当前会话工作区）' },
      sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'], description: '沙箱级别，默认 workspace-write（按适配器 sandboxMap 映射到各 CLI 自己的语义）' },
      model: { type: 'string', description: '指定该 agent 使用的模型（传给 CLI 的 --model）' },
      timeoutMs: { type: 'number', description: '超时毫秒，默认 600000（10 分钟）' },
    },
    async execute(args) {
      const agents = loadAgents(home)
      const agentName = args.agent || 'codex'
      const adapter = agents[agentName]
      if (!adapter) {
        return { ok: false, error: `未知 agent "${agentName}"。已注册: ${Object.keys(agents).join(', ')}。新 agent 请在插件 agents registry 配置中添加。` }
      }
      const cwd = args.cwd || process.cwd()
      const result = await agentCliExec(adapter, {
        prompt: args.task,
        cwd,
        sandbox: args.sandbox || 'workspace-write',
        model: args.model,
        timeoutMs: args.timeoutMs,
      })
      recordCall(home, {
        kind: 'agent',
        platform: `agent:${agentName}`,
        modelId: args.model || '(default)',
        modelIdOnPlatform: args.model || '(default)',
        promptTokens: result.usage ? result.usage.promptTokens : null,
        completionTokens: result.usage ? result.usage.completionTokens : null,
        cachedPromptTokens: result.usage ? result.usage.cachedPromptTokens : null,
        cost: null,
        currency: null,
        priceConfidence: 'unknown',
        note: `${agentName} ${result.ok ? 'ok' : 'fail'} in ${result.durationMs}ms, events=${result.eventCount || 0}`,
      })
      const lines = []
      lines.push(result.ok ? (result.finalMessage || '(无最终消息，查看事件统计)') : `失败: ${result.error}`)
      lines.push('', '---', `agent: ${agentName} (${adapter.displayName || agentName})｜耗时 ${(result.durationMs / 1000).toFixed(1)}s｜事件数 ${result.eventCount || 0}`)
      if (result.usage) lines.push(`tokens: ${result.usage.promptTokens ?? '?'} in / ${result.usage.completionTokens ?? '?'} out`)
      if (adapter.billingNote) lines.push(`计费说明: ${adapter.billingNote}`)
      const out = { ok: result.ok, text: lines.join('\n') }
      if (!result.ok) out.error = result.error
      return out
    },
  }))
  }

  /* ── model_ledger ─────────────────────────────────────────────────────── */
  if (enableLedger) {
  register(textTool({
    name: 'model_ledger',
    description: '查看模型调度费用账本：按平台/模型汇总，最近 10 条明细。可传 since (ISO 时间) 只看某时刻之后。',
    parameters: {
      since: { type: 'string', description: 'ISO 时间串，如 2026-09-09T00:00:00Z' },
    },
    async execute(args) {
      const s = summarize(home, args.since)
      const lines = [`账本（since ${s.since}，共 ${s.entriesShown}/${s.totalEntries} 条）`, '']
      lines.push('按平台:')
      for (const [k, v] of Object.entries(s.byPlatform)) {
        lines.push(`- ${k}: ${v.calls} 次｜${v.cost} ${v.currency || '?'}｜${v.promptTokens} in / ${v.completionTokens} out tokens`)
      }
      if (Object.keys(s.byModel).length) {
        lines.push('', '按模型:')
        for (const [k, v] of Object.entries(s.byModel)) {
          lines.push(`- ${k}: ${v.calls} 次｜${v.cost} ${v.currency || '?'}`)
        }
      }
      if (s.recent.length) {
        lines.push('', '最近明细:')
        for (const e of s.recent) {
          lines.push(`- ${e.at} ${e.platform}/${e.model}: ${e.cost ?? '?'} ${e.currency || ''} (${e.tokens})`)
        }
      }
      return { ok: true, text: lines.join('\n') }
    },
  }))
  }

  /* ── model_catalog_manage (legacy/admin opt-in) ───────────────────────── */
  if (enableCatalogManage) {
  register(textTool({
    name: 'model_catalog_manage',
    description: '管理模型目录（三层：出厂默认 → 用户覆盖 → 平台缓存）。show=浏览；upsert=新增/修改模型或平台（写入用户覆盖层，null 值删除字段，模型加 __delete:true 下架）；remove=删除覆盖恢复默认；discover=拉取平台 /v1/models 模型清单（需凭证）。',
    parameters: {
      action: { type: 'string', required: true, enum: ['show', 'upsert', 'remove', 'discover', 'bench-audit'] },
      target: { type: 'string', enum: ['model', 'platform', 'agent'], description: '操作对象类型（upsert/remove 必填）' },
      id: { type: 'string', description: '模型规范 ID 或平台键（upsert/remove 必填；show 可选过滤）' },
      data: { type: 'string', description: 'upsert 的 JSON 载荷（模型或平台对象，字符串形式）' },
      platform: { type: 'string', description: 'discover 的平台键' },
      adopt: { type: 'boolean', description: 'discover 时为清单中尚无目录条目的模型自动生成条目（价格为 unknown，随后可逐个补价）。默认 false' },
    },
    async execute(args) {
      const catalog = loadCatalog(home)
      if (args.action === 'show') {
        const lines = [`目录版本: ${catalog.version}（出厂 ${catalog.defaultsVersion}）`, '']
        const kw = args.id ? args.id.toLowerCase() : null
        lines.push('平台:')
        for (const [k, p] of Object.entries(catalog.platforms)) {
          if (kw && !k.toLowerCase().includes(kw) && !(p.displayName || '').includes(args.id || '\0')) continue
          lines.push(`- ${k}: ${p.displayName || ''} [${p.protocol}] ${p.baseURL}｜凭证 ${p.credentialRef || '(无)'}｜货币 ${p.currency || '?'}${p.timeVarying ? '｜峰谷计价' : ''}${p.thinkingStyle ? '｜思考:' + p.thinkingStyle : ''}`)
        }
        const agents = loadAgents(home)
        if (Object.keys(agents).length) {
          lines.push('', 'Agent CLI 注册表:')
          for (const [k, a] of Object.entries(agents)) {
            lines.push(`- ${k}: ${a.displayName || k}｜命令 ${JSON.stringify((a.command || []).slice(0, 3))}…｜解析 ${a.parseProfile || 'plain'}｜${a.note || ''}`)
          }
        }
        if (!kw) {
          lines.push('', `模型 (${catalog.models.length}):`)
          for (const m of catalog.models) {
            const priceKeys = Object.keys(m.prices || {})
            lines.push(`- ${m.id} (${m.vendor}): ctx ${Math.round((m.contextWindow || 0) / 1000)}K/out ${Math.round((m.maxTokens || 0) / 1000)}K｜输入 ${(m.input || ['text']).join('+')}｜思考 ${m.thinking ? '✓' : '✗'}｜报价平台 ${priceKeys.join(',') || '(无)'}`)
          }
        }
        return { ok: true, text: lines.join('\n') }
      }

      if (args.action === 'upsert') {
        if (!args.target || !args.id) return { ok: false, error: 'upsert 需要 target(model|platform) 和 id' }
        let data
        try { data = JSON.parse(args.data || '{}') } catch { return { ok: false, error: 'data 不是合法 JSON' } }
        const ov = readJsonSafe(overridesPath(home)) || {}
        if (args.target === 'model') {
          ov.models = Array.isArray(ov.models) ? ov.models : []
          const existing = ov.models.find((m) => m.id === args.id)
          if (existing) Object.assign(existing, data, { id: args.id })
          else ov.models.push({ id: args.id, ...data })
        } else if (args.target === 'agent') {
          ov.agents = ov.agents || {}
          ov.agents[args.id] = { ...(ov.agents[args.id] || {}), ...data }
        } else {
          ov.platforms = ov.platforms || {}
          ov.platforms[args.id] = { ...(ov.platforms[args.id] || {}), ...data }
        }
        writeJsonAtomic(overridesPath(home), ov)
        return { ok: true, text: `已写入用户覆盖层: ${args.target} ${args.id}（下次工具调用即生效；出厂层未动，remove 可恢复）` }
      }

      if (args.action === 'remove') {
        if (!args.target || !args.id) return { ok: false, error: 'remove 需要 target(model|platform|agent) 和 id' }
        const ov = readJsonSafe(overridesPath(home)) || {}
        if (args.target === 'model') {
          if (Array.isArray(ov.models)) {
            ov.models = ov.models.filter((m) => m.id !== args.id)
          }
        } else if (args.target === 'agent') {
          if (ov.agents) delete ov.agents[args.id]
        } else if (ov.platforms) {
          delete ov.platforms[args.id]
        }
        writeJsonAtomic(overridesPath(home), ov)
        return { ok: true, text: `已删除用户覆盖: ${args.target} ${args.id}（恢复出厂默认）` }
      }

      if (args.action === 'discover') {
        if (!args.platform) return { ok: false, error: 'discover 需要 platform' }
        const p = catalog.platforms[args.platform]
        if (!p) return { ok: false, error: `未知平台 ${args.platform}` }
        const apiKey = resolveCredential(home, p.credentialRef)
        if (!apiKey) return { ok: false, error: `平台 ${args.platform} 的凭证未找到` }
        const url = p.baseURL.replace(/\/+$/, '') + '/models'
        const res = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` } })
        if (!res.ok) return { ok: false, error: `HTTP ${res.status}` }
        const j = await res.json()
        const list = Array.isArray(j.data) ? j.data : Array.isArray(j) ? j : []
        const ids = list.map((m) => m.id || m.name || String(m)).filter(Boolean)
        const cache = readJsonSafe(platformCachePath(home)) || {}
        cache.platforms = cache.platforms || {}
        cache.platforms[args.platform] = { discoveredAt: new Date().toISOString(), modelIds: ids }
        writeJsonAtomic(platformCachePath(home), cache)

        // adopt：为清单中尚无目录条目的模型自动生成骨架条目（价格 unknown，路由时归入"暂无报价"组）
        let adopted = 0
        if (args.adopt === true) {
          const ov = readJsonSafe(overridesPath(home)) || {}
          ov.models = Array.isArray(ov.models) ? ov.models : []
          const known = new Set(catalog.models.map((m) => m.id))
          // 已知平台 modelId 也视为已知（避免重复建条目）
          for (const m of catalog.models) {
            const e = m.prices && m.prices[args.platform]
            if (e && e.modelId) known.add(e.modelId)
          }
          for (const mid of ids) {
            if (known.has(mid)) continue
            ov.models.push({
              id: mid, vendor: '(adopted, 待补)', contextWindow: 1000000, maxTokens: 131072,
              input: ['text'], thinking: false,
              capabilities: { code: 50, reasoning: 50, writing: 50, knowledge: 50, multimodal: 0, speed: 50 },
              capabilityConfidence: 'estimated',
              prices: { [args.platform]: { modelId: mid, input: null, output: null, confidence: 'unknown', note: 'discover 自动收录，价格待补' } },
            })
            adopted++
          }
          if (adopted > 0) writeJsonAtomic(overridesPath(home), ov)
        }
        const adoptNote = args.adopt === true
          ? `\n已自动收录 ${adopted} 个新模型骨架（能力/价格为占位，用 upsert 精化）。`
          : '\n（加 adopt:true 可自动为新模型建骨架条目）'
        return { ok: true, text: `拉取到 ${ids.length} 个模型 ID:\n${ids.join('\n')}\n${adoptNote}` }
      }

      if (args.action === 'bench-audit') {
        // 基准数据缺口审计：列出「能力分无公开基准支撑」的模型，指导 benchmarked 数据回填
        const est = catalog.models.filter((m) => !m.benchAnchors || Object.keys(m.benchAnchors).length === 0)
        const bench = catalog.models.filter((m) => m.benchAnchors && Object.keys(m.benchAnchors).length > 0)
        const hasRealPrice = (p) => !!p && (typeof p.input === 'number' || !!p.cacheMissInput)
        const unknownPrice = catalog.models.filter((m) => Object.values(m.prices || {}).some((p) => !hasRealPrice(p)))
        const anchorDesc = (m) => Object.entries(m.benchAnchors).map(([dim, a]) => dim + ':' + a.score + '(' + a.bench + ')').join(' ')
        const lines = [
          `基准数据审计：模型 ${catalog.models.length} 个`,
          `- 有权威基准锚点(anchored): ${bench.length} 个${bench.map((m) => ' ' + m.id + '[' + anchorDesc(m) + ']').join('')}`,
          `- 无基准锚点(估计/待回填): ${est.length} 个${est.slice(0, 30).map((m) => ' ' + m.id).join('')}`,
          `- 报价缺失(unknown): ${unknownPrice.length} 个${unknownPrice.map((m) => ' ' + m.id).join('')}`,
          '',
          '回填方法：benchAnchors:{dim:{bench,score,sourceUrl}} 权威出处 + benchmarkRefs 列表；',
          'code 维校准公式 code=min(100, 40+0.8×SWE基准)，详见 README「能力分的基准纪律」；',
          '切勿无源填充——能力分是路由心脏，宁缺毋假（无 public 记录则保持估计并靠实测工具补）。',
        ]
        return { ok: true, text: lines.join('\n') }
      }
      return { ok: false, error: `未知 action ${args.action}` }
    },
  }))
  }
}
