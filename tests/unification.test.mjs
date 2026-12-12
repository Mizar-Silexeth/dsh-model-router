import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'

function harness(config = {}, options = {}) {
  const home = options.homeIsFile
    ? path.join(mkdtempSync(path.join(tmpdir(), 'dsh-model-router-test-')), 'not-a-directory')
    : mkdtempSync(path.join(tmpdir(), 'dsh-model-router-test-'))
  const root = options.homeIsFile ? path.dirname(home) : home
  if (options.homeIsFile) writeFileSync(home, 'x')
  const tools = new Map()
  const activations = []
  const disposers = []
  const ctx = {
    effect(factory) {
      const dispose = factory()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    systemPrompt: { section: () => () => {} },
    subagents: {
      async startActivation(spec) {
        activations.push(spec)
        return {
          childId: 'child-1',
          name: 'model-dispatch',
          result: Promise.resolve(options.result ?? {
            stopReason: 'completed',
            output: [{ type: 'text', text: 'pong' }],
          }),
          async dispose() {
            if (options.dispose) await options.dispose()
          },
        }
      },
    },
  }
  ctx.get = (name) => name === 'subagents' ? ctx.subagents : undefined
  const cleanup = apply(ctx, { home, ...config })
  return {
    ctx,
    home,
    tools,
    activations,
    cleanup() {
      if (typeof cleanup === 'function') cleanup()
      for (const dispose of disposers) dispose()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

function execContext() {
  return { agent: { id: 'parent-1' }, signal: new AbortController().signal }
}

test('default surface keeps only CLI dispatch and ledger tools', () => {
  const h = harness()
  assert.deepEqual([...h.tools.keys()].sort(), ['agent_dispatch', 'model_ledger'])
  h.cleanup()
})

test('compatibility model dispatch can be enabled explicitly', () => {
  const h = harness({ enableModelDispatch: true })
  assert.ok(h.tools.has('model_dispatch'))
  assert.ok(!h.tools.has('model_route_plan'))
  assert.ok(!h.tools.has('model_catalog_manage'))
  h.cleanup()
})

test('model dispatch uses the official subagent runtime', async () => {
  const h = harness({ enableModelDispatch: true })
  const result = await h.tools.get('model_dispatch').execute({
    platform: 'tokenrhythm',
    model: 'egg-alpha-004',
    prompt: 'ping',
    maxTokens: 1,
  }, execContext())
  assert.match(result.text, /pong/)
  assert.equal(h.activations.length, 1)
  assert.equal(h.activations[0].provider, 'spawn')
  assert.deepEqual(h.activations[0].agentOptions, {
    provider: 'tokenrhythm',
    model: 'egg-alpha-004',
    maxTokens: 1,
  })
  assert.equal(h.activations[0].parent.id, 'parent-1')
  h.cleanup()
})

test('model dispatch rejects unsupported temperature instead of silently dropping it', async () => {
  const h = harness({ enableModelDispatch: true })
  const result = await h.tools.get('model_dispatch').execute({
    platform: 'tokenrhythm',
    model: 'egg-alpha-004',
    prompt: 'ping',
    temperature: 0.2,
  }, execContext())
  assert.equal(result.ok, false)
  assert.match(result.error, /temperature/)
  assert.equal(h.activations.length, 0)
  h.cleanup()
})

test('model dispatch requires a calling agent', async () => {
  const h = harness({ enableModelDispatch: true })
  const result = await h.tools.get('model_dispatch').execute({
    platform: 'tokenrhythm',
    model: 'egg-alpha-004',
    prompt: 'ping',
  }, { signal: new AbortController().signal })
  assert.equal(result.ok, false)
  assert.match(result.error, /calling agent/)
  assert.equal(h.activations.length, 0)
  h.cleanup()
})

test('model dispatch keeps success when ledger writing fails', async () => {
  const h = harness({ enableModelDispatch: true }, { homeIsFile: true })
  const result = await h.tools.get('model_dispatch').execute({
    platform: 'tokenrhythm',
    model: 'egg-alpha-004',
    prompt: 'ping',
  }, execContext())
  assert.equal(result.ok, true)
  assert.match(result.text, /pong/)
  assert.match(result.text, /ledger write failed/)
  assert.equal(h.activations.length, 1)
  h.cleanup()
})

test('model dispatch reports non-completed child results', async () => {
  const h = harness({ enableModelDispatch: true }, { result: { stopReason: 'failed', output: [], diagnostic: 'boom' } })
  const result = await h.tools.get('model_dispatch').execute({
    platform: 'tokenrhythm',
    model: 'egg-alpha-004',
    prompt: 'ping',
  }, execContext())
  assert.equal(result.ok, false)
  assert.match(result.error, /failed.*boom/)
  h.cleanup()
})

test('model dispatch rejects malformed messages before activation', async () => {
  const h = harness({ enableModelDispatch: true })
  const bad = await h.tools.get('model_dispatch').execute({
    platform: 'tokenrhythm',
    model: 'egg-alpha-004',
    messages: 'not-json',
  }, execContext())
  assert.equal(bad.ok, false)
  assert.match(bad.error, /messages is not valid JSON/)
  const notArray = await h.tools.get('model_dispatch').execute({
    platform: 'tokenrhythm',
    model: 'egg-alpha-004',
    messages: '{"role":"user"}',
  }, execContext())
  assert.equal(notArray.ok, false)
  assert.match(notArray.error, /must be a JSON array/)
  assert.equal(h.activations.length, 0)
  h.cleanup()
})

test('model dispatch honors its timeout', async () => {
  const h = harness({ enableModelDispatch: true })
  h.ctx.subagents.startActivation = async (spec) => ({
    childId: 'child-1',
    name: 'model-dispatch',
    result: new Promise((_resolve, reject) => {
      spec.signal.addEventListener('abort', () => reject(spec.signal.reason), { once: true })
    }),
    async dispose() {},
  })
  const result = await h.tools.get('model_dispatch').execute({
    platform: 'tokenrhythm',
    model: 'egg-alpha-004',
    prompt: 'ping',
    timeoutMs: 20,
  }, execContext())
  assert.equal(result.ok, false)
  assert.match(result.error, /model_dispatch timeout/)
  h.cleanup()
})

test('model dispatch keeps success when activation cleanup fails', async () => {
  const h = harness({ enableModelDispatch: true }, { dispose: async () => { throw new Error('cleanup boom') } })
  const result = await h.tools.get('model_dispatch').execute({
    platform: 'tokenrhythm',
    model: 'egg-alpha-004',
    prompt: 'ping',
  }, execContext())
  assert.equal(result.ok, true)
  assert.match(result.text, /cleanup boom/)
  h.cleanup()
})
