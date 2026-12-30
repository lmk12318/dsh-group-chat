/**
 * Minimal in-memory mocks for the DSH services the group-chat Host half uses.
 * No profile, network or persistence dependency: everything is a plain object.
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export function makeUnit() {
  const tables = { groups: {} }
  return {
    tables,
    async loadAll() { return { tables: structuredClone(tables), global: undefined } },
    async putRecord(table, key, value) { tables[table][key] = structuredClone(value) },
    async deleteRecord(table, key) { delete tables[table][key] },
    async deleteRecords(table, keys) { for (const key of keys) delete tables[table][key] },
  }
}

/**
 * A mock Agent whose Session emits DSH-shaped events.
 * `followup` may throw synchronously (see `failFollowup`).
 */
export function makeAgent(ctx, id, options = {}) {
  const agent = {
    id,
    events: [],
    prompts: [],
    canceled: 0,
    failFollowup: options.failFollowup ?? false,
    busy: options.busy ?? false,
    autoTurn: options.autoTurn ?? false,
    reply: options.reply,
    ctx: { presetId: options.preset ?? 'standard' },
    // Mirrors the Host AgentModel: the last recorded selection, else a usable default.
    model: {
      selection: options.model ?? { provider: 'magpie', model: 'group/daily' },
      current() { return this.selection },
    },
    session: null,
    followup(message) {
      if (agent.failFollowup) throw new Error('session disposed mid-flight')
      agent.prompts.push(message.content[0].text)
      const push = (type, data) => {
        const event = { type, seq: agent.events.length, time: Date.now(), data }
        agent.events.push(event)
        ctx.emitRaw(agent, event)
      }
      // Emulate the DSH order: turn/start -> user/message -> assistant -> turn/end.
      push('turn/start', { turn: agent.turnCounter = (agent.turnCounter ?? 0) + 1 })
      push('user/message', message)
      if (agent.autoTurn) {
        queueMicrotask(() => {
          push('assistant/message', {
            turn: agent.turnCounter,
            message: { content: [{ type: 'text', text: agent.reply ?? `reply from ${id}` }] },
          })
          push('turn/end', { turn: agent.turnCounter, reason: { kind: 'completed' } })
        })
      }
    },
  }
  const session = {
    header: { id, agentPreset: options.preset ?? 'standard' },
    get seq() { return agent.events.length },
    append(type, data) {
      const event = { type, seq: agent.events.length, time: Date.now(), data }
      agent.events.push(event)
      ctx.emitRaw(agent, event)
    },
    snapshotEvents() { return agent.events },
  }
  agent.session = session
  return agent
}

/** A mock ctx that records every contract the Host half relies on. */
export function makeMockCtx(options = {}) {
  const listeners = []
  const preStepListeners = []
  const guards = []
  const tools = {}
  const agents = new Map()
  const recomposed = []
  const createdSessions = []
  const deletedSessions = []
  const canceledSessions = []
  const selectedModels = []
  let sessionCounter = 0

  const ctx = {
    listeners, preStepListeners, guards, tools, agents, recomposed,
    createdSessions, deletedSessions, canceledSessions, selectedModels,
    modelCatalogHang: false, modelCatalogHangFor: null,
    modelCatalogError: null, modelCatalogErrorFor: null,
    selectModelHang: false, selectModelHangFor: null,
    selectModelError: null, selectModelErrorFor: null,
    on(name, fn) {
      if (name === 'session/event') listeners.push(fn)
      if (name === 'agent/pre-step') preStepListeners.push(fn)
    },
    emitRaw(agent, event) { for (const fn of listeners) fn({ id: agent.id }, event) },
    logger: { warn() {}, error() {}, info() {} },
    get(name) {
      if (name === 'agents') {
        return {
          get: (id) => agents.get(id),
          turnBoundaryOf: (session) => ({
            openTurnStartSeq: null,
            lastTurn: (session?.events ?? []).filter((e) => e.type === 'turn/start').length,
          }),
        }
      }
      if (name === 'llm') {
        const unavailable = new Set(options.unavailableModels ?? [])
        return {
          isModelInCatalog: async (provider, model) => {
            const route = `${provider}/${model}`
            if (ctx.modelCatalogError && (!ctx.modelCatalogErrorFor || ctx.modelCatalogErrorFor === route)) {
              throw ctx.modelCatalogError
            }
            if (ctx.modelCatalogHang || ctx.modelCatalogHangFor === route) return new Promise(() => {})
            return !unavailable.has(route)
          },
        }
      }
      if (name === 'agentDefaultModel') {
        return {
          currentSelection: () => (Object.hasOwn(options, 'defaultModel')
            ? options.defaultModel
            : { provider: 'magpie', model: 'group/daily' }),
        }
      }
      return undefined
    },
    tools: {
      register(def) { tools[def.name] = def; this[def.name] = def },
      guard(fn) { guards.push(fn) },
    },
    systemPrompt: {
      section(def) { this.sectionDefinition = def },
      tools(fn) { this.toolsProvider = fn },
    },
    agentPresets: {
      presets: [
        { id: 'standard', name: '标准' },
        { id: 'minimal', name: '极简' },
        { id: 'broken-one', name: '损坏', broken: 'preset failed to load' },
      ],
      async list() { return this.presets },
      presetForSession(session) { return session?.header?.agentPreset ?? null },
      composedPreset(agentCtx) { return agentCtx?.presetId ?? 'standard' },
      async recompose(agentCtx, id) { agentCtx.presetId = id; recomposed.push(id) },
    },
    sessionController: {
      async create(request = {}) {
        const id = `s-created-${++sessionCounter}`
        const agent = makeAgent(ctx, id, { preset: request.agentPreset, autoTurn: options.autoTurn })
        agents.set(id, agent)
        createdSessions.push(id)
        return { sessionId: id, agentPreset: request.agentPreset }
      },
      async selectModel(request) {
        selectedModels.push(request)
        if (ctx.selectModelError && (!ctx.selectModelErrorFor || ctx.selectModelErrorFor === request.sessionId)) {
          throw ctx.selectModelError
        }
        if (ctx.selectModelHang || ctx.selectModelHangFor === request.sessionId) return new Promise(() => {})
        const agent = agents.get(request.sessionId)
        if (!agent) return { error: { message: `missing session ${request.sessionId}` } }
        if (agent.model) agent.model.selection = { provider: request.provider, model: request.model }
        return { selected: { provider: request.provider, model: request.model } }
      },
      async resolveAgent(sessionId) {
        const agent = agents.get(sessionId)
        if (!agent) return { error: { message: `missing session ${sessionId}` } }
        return { agent }
      },
      cancel({ sessionId }) {
        canceledSessions.push(sessionId)
        const agent = agents.get(sessionId)
        if (agent) agent.canceled++
        return { accepted: true }
      },
      async wait() {
        return { reason: 'idle', state: { cursor: 0, active: false, running: false, queue: null, pendingInput: [] }, output: { records: [], truncated: false } }
      },
      async prompt(request) {
        const agent = agents.get(request.sessionId)
        agent.followup(createUserMessage({ content: request.content, source: { kind: 'user' } }))
        return { accepted: true }
      },
    },
    sessionQuery: {
      async readTitle(id) { return { title: `标题-${id.slice(-3)}` } },
      async listSessions() { return [] },
    },
    workspaceRegistry: {
      list: () => [{ id: 'ws-1', title: '工作区一' }],
      resolveBySession: () => ({ id: 'ws-1' }),
      async archiveSession(id) { deletedSessions.push(id) },
      async deleteSession(id) { deletedSessions.push(id); agents.delete(id) },
    },
    async list() { return { items: [] } },
  }
  ctx.addAgent = (agent) => { agents.set(agent.id, agent); return agent }
  return ctx
}

/** Let pending microtasks and timers settle. */
export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
