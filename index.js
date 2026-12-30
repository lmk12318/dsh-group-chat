/**
 * Host half of @lmk/dsh-group-chat.
 *
 * The group chat IS a real DSH Session and acts as the project manager (主持人)
 * itself: user messages typed in the group conversation run on that Session's
 * own Agent (with a selectable group preset), render in the normal conversation
 * UI, and can call `group_dispatch` to delegate work to member role Sessions.
 *
 * `group_dispatch` starts the assigned member Sessions (each with its own
 * preset and its own conversation history), waits for them to finish, restores
 * their presets, and returns all results as one tool result so the group
 * moderator summarizes them directly in the group chat.
 */
import { randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const inject = [
  'storage',
  'tools',
  'systemPrompt',
  'agentPresets',
  'sessionController',
  'sessionQuery',
  'workspaceRegistry',
  'llm',
  'agentDefaultModel',
  'typert',
]

const UNIT_NAME = 'dsh_group_chat_v3'
const MEMBER_TIMEOUT_MS = 30 * 60 * 1000
const MEMBER_TIMEOUT_MAX_MS = 24 * 60 * 60 * 1000
const MEMBER_QUIESCE_TIMEOUT_MS = 30 * 1000
const MEMBER_MODEL_PREFLIGHT_TIMEOUT_MS = 8 * 1000

const formatBudgetMs = (ms) => (ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`)

/** Positive finite timeout only: invalid/disabled values fall back to the default and large ones are capped. */
function normalizeMemberTimeoutMs(value) {
  const ms = Number(value)
  if (!Number.isFinite(ms) || ms <= 0) return MEMBER_TIMEOUT_MS
  return Math.min(Math.floor(ms), MEMBER_TIMEOUT_MAX_MS)
}

const textOutput = {
  schema: { type: 'string' },
  render(_args, value) {
    return [{ type: 'text', text: String(value) }]
  },
}

const DISPATCH_TOOL_BASE = {
  name: 'group_dispatch',
  description: '把群聊任务分派给一个或多个成员角色会话，并等待它们完成后一次性返回结果。用于把专业工作拆给对应角色；收到结果后由你（群聊主持人）汇总回复用户。注意：assignments 必须是数组本身，不要传成 JSON 字符串。',
  parameters: {
    assignments: {
      required: true,
      description: '派工列表；必须是 JSON 数组本身（不要包成字符串），每项包含成员名（displayName 或会话 id）与具体任务说明。',
      examples: [[{ member: '开发', task: '检查 index.js 的参数校验' }]],
      oneOf: [
        {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              member: { type: 'string', required: true, description: '成员的群内显示名（如「开发」「测试」）或会话 id。' },
              task: { type: 'string', required: true, description: '交给该成员的具体任务、背景、边界与交付要求。' },
            },
          },
        },
        { type: 'string', description: '兼容模型把 JSON 数组序列化成字符串的情形，内部会解析为数组。' },
      ],
    },
  },
  output: textOutput,
}

/** Roster lines used by the per-group tool description. */
const memberRosterLines = (group) => {
  const members = Array.isArray(group?.members) ? group.members : []
  if (members.length === 0) return '（当前群还没有成员）'
  return members.map((member) => {
    const name = String(member?.displayName ?? '').trim() || '未命名成员'
    return `- ${name}${member?.agentPreset ? `（预设 ${member.agentPreset}）` : '（沿用会话预设）'}`
  }).join('\n')
}

/**
 * Build the dispatch schema for one group so the moderator sees exactly which
 * members are dispatchable and is told to pick only the necessary subset.
 */
const buildDispatchTool = (group) => {
  const members = Array.isArray(group?.members) ? group.members : []
  const names = members
    .map((member) => String(member?.displayName ?? '').trim())
    .filter(Boolean)
  const nameList = names.length > 0 ? names.join('、') : '（暂无成员）'
  return {
    ...DISPATCH_TOOL_BASE,
    description: [
      '把群聊任务分派给本群成员角色会话，并等待它们完成后一次性返回结果。',
      `本群可选成员：\n${memberRosterLines(group)}`,
      '先分析任务再派工：只选择完成当前任务所必需的成员（可选子集，通常先派 1 位；需要验证时再派其他成员）。未被选中的成员不会被拉起；名单外的成员无法派工（会被跳过并提醒）。',
      '收到结果后由你（群聊主持人）核对并汇总回复用户。',
      '注意：assignments 必须是数组本身，不要传成 JSON 字符串。',
    ].join('\n'),
    parameters: {
      assignments: {
        ...DISPATCH_TOOL_BASE.parameters.assignments,
        description: `派工列表；只列出必要的成员（本群可选成员：${nameList}）。必须是 JSON 数组本身（不要包成字符串），每项包含成员名（displayName 或会话 id）与具体任务说明。`,
        oneOf: [
          {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                member: {
                  type: 'string',
                  required: true,
                  description: `成员在本群的显示名（可选：${nameList}）或会话 id；名单外的成员无法派工（会被跳过并提醒）。`,
                },
                task: { type: 'string', required: true, description: '交给该成员的具体任务、背景、边界与交付要求。' },
              },
            },
          },
          { type: 'string', description: '兼容模型把 JSON 数组序列化成字符串的情形，内部会解析为数组。' },
        ],
      },
    },
  }
}

export function registerToolDefinitions(ctx, getEngine) {
  const activeGroupForCall = (exec) => {
    const engine = getEngine()
    const sessionId = exec?.agent?.id
    if (!engine || !sessionId) return null
    return engine.groupBySessionId(sessionId)
  }
  ctx.tools.guard((exec) => {
    if (exec.name !== 'group_dispatch') return undefined
    return activeGroupForCall(exec) ? undefined : 'group_dispatch 只能在群聊会话（主持人）中调用。'
  })
  ctx.tools.register(defineTool({
    ...DISPATCH_TOOL_BASE,
    async execute(args, exec) {
      const engine = getEngine()
      const group = activeGroupForCall(exec)
      if (!engine || !group) return '当前不在群聊会话中，无法调用 group_dispatch。'
      return engine.dispatchTasks(group, parseAssignments(args?.assignments), exec?.signal)
    },
  }))
}

/** Tolerate models that JSON-stringify the assignments array instead of sending it raw. */
function parseAssignments(raw) {
  if (Array.isArray(raw)) return raw
  if (typeof raw !== 'string') return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

const SKIPPED_LABEL_MAX = 40

const isOpaqueMemberReference = (text) =>
  /^session[-_]/i.test(text)
  || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)
  || /^[a-z][a-z0-9+.-]*:\/\//i.test(text)
  || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)
  || /^[a-z0-9_-]{24,}$/i.test(text)

/**
 * Turn requested-but-skipped member references into safe, de-duplicated labels.
 * Session ids and opaque references are never echoed; labels drop leading `@`
 * and control characters and are capped to SKIPPED_LABEL_MAX characters.
 */
export const describeSkippedMembers = (rawNames) => {
  const labels = new Set()
  const hiddenRefs = new Set()
  for (const raw of Array.isArray(rawNames) ? rawNames : []) {
    const cleaned = String(raw ?? '')
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
      .trim()
      .replace(/^@+/, '')
      .trim()
    if (!cleaned) {
      labels.add('名单外成员')
      continue
    }
    if (isOpaqueMemberReference(cleaned)) {
      hiddenRefs.add(cleaned)
      continue
    }
    const chars = Array.from(cleaned)
    labels.add(chars.length > SKIPPED_LABEL_MAX
      ? `${chars.slice(0, SKIPPED_LABEL_MAX - 1).join('')}…`
      : cleaned)
  }
  if (hiddenRefs.size === 1) labels.add('名单外成员')
  else if (hiddenRefs.size > 1) labels.add(`名单外引用（${hiddenRefs.size} 个）`)
  return [...labels]
}

function markRemoteMethod(proto, methodName) {
  const marker = {
    kind: 'method',
    name: methodName,
    static: false,
    private: false,
    addInitializer(fn) {
      fn.call({})
    },
  }
  try {
    Remote(proto[methodName], marker)
  } catch (error) {
    console.warn(`[dsh-group-chat] Remote marker 失败（${methodName}）: ${error?.message ?? error}`)
  }
}

class GroupChatRuntime extends TypertRemoteService {
  constructor(ctx, engine) {
    super(ctx, 'groupChat')
    this._engine = engine
  }
  catalog(request) { return this._engine.catalog(request ?? {}) }
  getGroup(request) { return this._engine.getGroup(request?.groupId) }
  groupForSession(request) { return this._engine.groupForSession(request ?? {}) }
  createGroup(request) { return this._engine.createGroup(request ?? {}) }
  updateGroup(request) { return this._engine.updateGroup(request ?? {}) }
  deleteGroup(request) { return this._engine.deleteGroup(request?.groupId) }
  sendMessage(request) { return this._engine.sendMessage(request ?? {}) }
  stopRun(request) { return this._engine.stopRun(request?.groupId) }
}
const REMOTE_METHODS = [
  'catalog', 'getGroup', 'groupForSession', 'createGroup', 'updateGroup', 'deleteGroup', 'sendMessage', 'stopRun',
]
for (const method of REMOTE_METHODS) markRemoteMethod(GroupChatRuntime.prototype, method)

const srcJsonCodec = (typeSymbol) => ({ mode: 'src-json', typeSymbol })
const invoke = (method, params = []) => ({
  id: `dsh-group-chat#groupChat/${method}`,
  service: 'groupChat',
  namespace: 'groupChat',
  method,
  invocation: { kind: 'direct' },
  parameters: params.map((name) => ({
    name,
    wire: name,
    source: 'json',
    codec: srcJsonCodec(`dsh-group-chat#${method}:${name}`),
  })),
  result: srcJsonCodec(`dsh-group-chat#${method}:result`),
})
const TYPERT_MANIFEST = {
  package: 'dsh-group-chat',
  face: 'host',
  schemas: [],
  model: {
    services: [{
      key: 'groupChat',
      exportName: 'GroupChatRuntime',
      description: '群聊协作配置与消息通道。',
      tags: [],
      members: REMOTE_METHODS.map((method) => ({
        kind: 'method',
        name: method,
        signature: `${method}(request: unknown): Promise<unknown>`,
      })),
    }],
    events: [],
    objects: [],
  },
  invocations: [
    invoke('catalog', ['request']),
    invoke('getGroup', ['request']),
    invoke('groupForSession', ['request']),
    invoke('createGroup', ['request']),
    invoke('updateGroup', ['request']),
    invoke('deleteGroup', ['request']),
    invoke('sendMessage', ['request']),
    invoke('stopRun', ['request']),
  ],
}

function extractText(content) {
  if (!Array.isArray(content)) return ''
  return content.filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

/** Normalize a group id argument that may arrive as a bare string or an object. */
function readGroupId(input) {
  if (typeof input === 'string') return input.trim()
  if (input && typeof input === 'object') return String(input.groupId ?? input.id ?? '').trim()
  return ''
}

/** Normalize a member reference: trims, drops a leading @, and matches by name or id. */
function matchMember(members, raw) {
  const key = String(raw ?? '').trim().replace(/^@+/, '').trim()
  if (!key) return { member: null, ambiguous: false }
  const byId = members.filter((member) => member.sessionId === key)
  if (byId.length === 1) return { member: byId[0], ambiguous: false }
  if (byId.length > 1) return { member: null, ambiguous: true }
  const byName = members.filter((member) => member.displayName === key)
  if (byName.length === 1) return { member: byName[0], ambiguous: false }
  if (byName.length > 1) return { member: null, ambiguous: true }
  return { member: null, ambiguous: false }
}

export async function createEngine(ctx, unit, options = {}) {
  const memberTimeoutMs = normalizeMemberTimeoutMs(options?.memberTimeoutMs)
  // A model preflight must never outlive the member budget or hang the dispatch.
  const modelPreflightTimeoutMs = Math.max(1, Math.min(MEMBER_MODEL_PREFLIGHT_TIMEOUT_MS, memberTimeoutMs))
  let queue = Promise.resolve()
  const serialize = (fn) => (...args) => {
    const job = () => fn(...args)
    const next = queue.then(job, job)
    queue = next.catch(() => {})
    return next
  }
  const readGroups = async () => {
    const { tables } = await unit.loadAll()
    return Object.values(tables.groups ?? {}).filter(Boolean)
  }
  const putGroup = (group) => unit.putRecord('groups', group.id, group)

  const groupsById = new Map()
  const groupsBySession = new Map() // groupSessionId -> group
  const memberContexts = new Map() // memberSessionId -> { group, member }
  const activeDispatches = new Map() // groupId -> { abortController, memberSessionIds }
  const activeTurns = new Set() // groupIds whose own Session turn is running
  const waiters = new Map() // sessionId -> Set of waiters
  const memberLocks = new Map() // memberSessionId -> tail promise (per-member serialization)
  const inFlight = new Set() // promises of running dispatches

  const rememberGroup = (group) => {
    groupsById.set(group.id, group)
    if (group.sessionId) groupsBySession.set(group.sessionId, group)
  }
  const forgetGroup = (group) => {
    groupsById.delete(group.id)
    if (group.sessionId && groupsBySession.get(group.sessionId)?.id === group.id) {
      groupsBySession.delete(group.sessionId)
    }
  }

  for (const group of await readGroups()) rememberGroup(group)

  /** Serialize group-record writes so a dispatch-time cache update cannot be lost. */
  const persistGroup = serialize(async (group) => {
    await putGroup(group)
  })

  const resolveAgentOrThrow = async (sessionId) => {
    const found = await ctx.sessionController.resolveAgent(sessionId)
    if (found && typeof found === 'object' && 'error' in found && found.error) {
      throw new Error(found.error.message ?? `会话 ${sessionId} 不可用`)
    }
    const agent = found && typeof found === 'object' && 'agent' in found ? found.agent : found
    if (!agent?.session) throw new Error(`无法打开会话 ${sessionId}`)
    return agent
  }

  const titleCache = new Map()
  const sessionTitle = async (sessionId) => {
    const cached = titleCache.get(sessionId)
    if (cached && Date.now() - cached.at < 15000) return cached.title
    let title = `未命名会话 ${sessionId.slice(-4)}`
    try {
      const snapshot = await ctx.sessionQuery.readTitle(sessionId)
      if (snapshot?.title) title = snapshot.title
    } catch {}
    if (titleCache.size >= 500) titleCache.clear()
    titleCache.set(sessionId, { title, at: Date.now() })
    return title
  }

  const rosterText = (group) => (group.members ?? []).map((member) =>
    `- ${member.displayName}${member.agentPreset ? `（预设 ${member.agentPreset}）` : ''}`).join('\n')

  const groupBySessionId = (sessionId) => groupsBySession.get(sessionId) ?? null
  const isGroupActive = (groupId) => activeDispatches.has(groupId) || activeTurns.has(groupId)

  const setTimeoutCancelable = (fn, ms) => {
    const timer = setTimeout(fn, ms)
    return () => clearTimeout(timer)
  }

  /**
   * Run one preflight read under a bounded budget and an optional abort signal.
   * Late fulfilment/rejection is consumed here and never changes the outcome,
   * and every path clears its timer and abort listener.
   */
  const withPreflightBudget = (run, timeoutMs, signal, label) => {
    if (signal?.aborted) return Promise.resolve({ ok: false, cancelled: true, error: `${label}已取消` })
    return new Promise((resolve) => {
      let settled = false
      let cancelTimer = null
      let onAbort = null
      const finish = (result) => {
        if (settled) return
        settled = true
        cancelTimer?.()
        try { signal?.removeEventListener?.('abort', onAbort) } catch {}
        resolve(result)
      }
      onAbort = () => finish({ ok: false, cancelled: true, error: `${label}已取消` })
      cancelTimer = setTimeoutCancelable(
        () => finish({ ok: false, timedOut: true, error: `${label}超时（${formatBudgetMs(timeoutMs)}）` }),
        timeoutMs,
      )
      try { signal?.addEventListener?.('abort', onAbort, { once: true }) } catch {}
      Promise.resolve().then(run).then(
        (value) => finish({ ok: true, value }),
        (error) => finish({ ok: false, failed: true, error: error?.message ?? String(error) }),
      )
    })
  }

  /**
   * Wait for the turn that carries exactly our dispatched message.
   *
   * The waiter is bound to the message id we queued: only the `user/message`
   * event carrying that id admits it, the owning turn number is taken from the
   * `turn/start` that preceded it, and only that turn's assistant output and
   * `turn/end` settle it. A turn that was already running for another purpose
   * is therefore never mistaken for our result.
   */
  const createTurnWaiter = (sessionId, expectedMessageId, baselineSeq, signal, timeoutMs = memberTimeoutMs) => {
    const waiter = {
      sessionId,
      expectedMessageId,
      baselineSeq,
      admitted: false,
      turn: null,
      pendingTurn: null,
      parts: [],
      settled: false,
      cancelTimer: null,
      resolve: null,
      reject: null,
    }
    const promise = new Promise((resolve, reject) => {
      waiter.resolve = resolve
      waiter.reject = reject
    })
    // Keep the rejection handled even when the caller never awaits it.
    promise.catch(() => {})
    const cleanup = () => {
      waiter.cancelTimer?.()
      signal?.removeEventListener('abort', onAbort)
      const set = waiters.get(sessionId)
      if (set) {
        set.delete(waiter)
        if (set.size === 0) waiters.delete(sessionId)
      }
    }
    waiter.finish = (value, error) => {
      if (waiter.settled) return
      waiter.settled = true
      cleanup()
      if (error) waiter.reject(error)
      else waiter.resolve(value)
    }
    waiter.cancel = (reason) => {
      const error = reason instanceof Error ? reason : new Error(String(reason ?? '已取消'))
      waiter.finish(null, error)
    }
    const onAbort = () => waiter.cancel(new Error('已取消'))
    waiter.cancelTimer = setTimeoutCancelable(() => waiter.cancel(new Error('成员执行超时')), timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) {
      onAbort()
      return { promise, cancel: waiter.cancel }
    }
    if (!waiters.has(sessionId)) waiters.set(sessionId, new Set())
    waiters.get(sessionId).add(waiter)
    return { promise, cancel: waiter.cancel }
  }

  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id
    if (!sessionId) return

    // Track active turns on group (moderator) sessions.
    const group = groupsBySession.get(sessionId)
    if (group) {
      if (event.type === 'turn/start') activeTurns.add(group.id)
      else if (event.type === 'turn/end') activeTurns.delete(group.id)
    }

    const set = waiters.get(sessionId)
    if (!set || set.size === 0) return
    for (const waiter of [...set]) {
      if (waiter.settled) continue
      if (event.type === 'turn/start') {
        if (Number(event.seq) >= Number(waiter.baselineSeq)) waiter.pendingTurn = event.data?.turn
        continue
      }
      if (event.type === 'user/message') {
        if (event.data?.id === waiter.expectedMessageId) {
          waiter.admitted = true
          waiter.turn = waiter.pendingTurn
        }
        continue
      }
      if (!waiter.admitted) {
        // A gate (e.g. session archived mid-dispatch) can end the turn as
        // non-completed without ever admitting our user/message.
        if (event.type !== 'turn/end' || waiter.pendingTurn === undefined) continue
        if (event.data?.turn !== waiter.pendingTurn) continue
        const reason = event.data?.reason?.kind
        if (reason && reason !== 'completed') {
          const detail = event.data?.reason?.error?.message
          const message = detail
            ? `回合被拦截未执行（${reason}）：${detail}`
            : `回合被拦截未执行（${reason}）`
          waiter.finish(null, new Error(message))
        }
        continue
      }
      if (event.type === 'assistant/message') {
        if (event.data?.turn !== waiter.turn) continue
        const text = extractText(event.data?.message?.content)
        if (text) waiter.parts.push(text)
        continue
      }
      if (event.type === 'turn/end') {
        if (event.data?.turn !== waiter.turn) continue
        const text = waiter.parts.join('\n').trim()
        const reason = event.data?.reason?.kind
        if (reason && reason !== 'completed') {
          // Aborted / blocked / error turns are failures, never a "completed" result.
          const detail = event.data?.reason?.error?.message ?? reason
          const message = text ? `${text}\n（本轮未正常结束：${detail}）` : `本轮未正常结束：${detail}`
          waiter.finish(null, new Error(message))
        } else {
          waiter.finish(text || '（成员未产生文字结果）')
        }
      }
    }
  })

  // ── 每会话动态提示与工具声明 ──────────────────────────────────────────────
  ctx.systemPrompt.section({
    name: 'dsh-group-chat',
    order: 10400,
    text: ({ session }) => {
      const sessionId = session?.id
      if (!sessionId) return ''
      const group = groupsBySession.get(sessionId)
      if (group) {
        if (group.mode === 'free') {
          return [
            `【群聊 · ${group.title}】你是本群的主持人（项目经理），你的回复直接展示在群聊界面里。`,
            '群聊采用自由发言模式：先自行分析用户的话题，再决定请哪些成员发表观点。默认只请与该话题相关的成员，不要默认全员；只有话题确实需要多方独立视角时，才并行邀请多位成员。有前后依赖时分批邀请，不要一次性全拉；未被选中的成员不会被拉起。',
            '收到各方观点后综合呈现，供用户参考；assignments 可只列出部分成员，名单外的成员无法派工（会被跳过并提醒）。',
            `群成员角色：\n${rosterText(group)}`,
            '提示：group_dispatch 会等待成员全部完成后一次性返回结果；assignments 必须是数组本身，不要传成 JSON 字符串。涉及代码修改、文件检索、多步骤排查或实现的任务，应派给对应成员，主持人不要独自包揽长链条执行。',
          ].join('\n')
        }
        return [
          `【群聊 · ${group.title}｜主持人】你是本群主持人（项目经理），你的回复直接展示在群聊界面里，用户也在看这里。`,
          `群成员角色（各自是独立的角色会话，能参考自己的历史）：\n${rosterText(group)}`,
          '工作方式：',
          '1. 用户消息一律由你承接。寒暄、确认需求或简单澄清可以直接回复；凡涉及代码修改、文件检索、多步骤排查或实现的专业任务，必须先自行分析任务、判断需要哪些角色，再调用 group_dispatch，不要独自包揽长链条工具调用。',
          '2. 派工前先分析：明确目标、涉及的技术面与是否需要验证。默认只派完成当前任务所必需的成员，不要因为「都在群里」就默认全员派工；派工是可选的子集，未被选中的成员不会被拉起。',
          '3. 单一阶段能完成的任务只派一位成员（例如纯代码改动只派「开发」）；需要验证或属于不同专业面时再派其他成员（例如需要跑测试时再派「测试」）；有前后依赖的任务分批次派（先实现，收到结果后再派验证），不要一次性把有依赖的成员全部拉起。',
          '4. 只有任务彼此独立、可以并行时才一次并行派给多位成员，并在各自的 task 里写清目标、边界与交付要求。',
          '5. 调用时 assignments 必须是 JSON 数组本身（如 [{"member":"开发","task":"..."}]），不要传成 JSON 字符串；成员名须使用本群名单内的显示名或会话 id，名单外的成员无法派工（会被跳过并提醒）。',
          '6. group_dispatch 会等被派成员全部完成后一次性返回结果。收到结果后请核对、汇总并直接给出清晰的回复；如成员结果有误或不足，可再次 group_dispatch 追问或返工。',
          '7. 你自己可以统筹和协调，但不要越俎代庖替成员完成本该交给角色的专业工作；成员不能调用 group_dispatch。',
        ].join('\n')
      }
      const memberInfo = memberContexts.get(sessionId)
      if (memberInfo) {
        const { group: g, member } = memberInfo
        return [
          `【群聊 · ${g.title}｜成员任务】你是本群的角色成员「${member.displayName}」，本轮收到主持人（项目经理）派发的任务。`,
          '请专注完成该任务并给出清晰、具体的结果说明（工具会把你的最终结果回传给群聊主持人汇总，群成员名单见下）。',
          `群成员：${(g.members ?? []).map((m) => m.displayName).join('、')}`,
          '注意：你本轮只需完成本职任务，不要调用 group_dispatch，也不要试图替其他成员干活。',
        ].join('\n')
      }
      return ''
    },
  })

  ctx.systemPrompt.tools(({ session }) => {
    const sessionId = session?.id
    const group = sessionId ? groupsBySession.get(sessionId) : null
    return group ? { schemas: [buildDispatchTool(group)] } : { schemas: [] }
  })

  // ── 成员派工与结果回收 ────────────────────────────────────────────────────
  const withMemberLock = (sessionId, fn) => {
    const previous = memberLocks.get(sessionId) ?? Promise.resolve()
    const run = previous.then(fn, fn)
    const tail = run.then(() => {}, () => {})
    memberLocks.set(sessionId, tail)
    void tail.then(() => {
      if (memberLocks.get(sessionId) === tail) memberLocks.delete(sessionId)
    })
    return run
  }

  const stopMemberAgent = async (sessionId) => {
    try { ctx.sessionController.cancel?.({ sessionId }) } catch {}
    try {
      await ctx.sessionController.wait?.({
        sessionId,
        timeoutMs: MEMBER_QUIESCE_TIMEOUT_MS,
        afterSeq: -1,
        maxMessages: 1,
      })
    } catch {}
  }

  const resolvePreset = (agent) => ctx.agentPresets.presetForSession?.(agent.session)
    ?? agent.session?.header?.agentPreset
    ?? ctx.agentPresets.composedPreset?.(agent.ctx)
    ?? null

  const dispatchTasks = async (group, rawAssignments, signal) => {
    if (!group?.members?.length) return '当前群聊尚未配置成员角色，请先在「群聊设置」中添加成员。'
    if (activeDispatches.has(group.id)) return '上一轮派工仍在进行中，请等待当前派工返回后再发起新的派工。'

    const assignments = parseAssignments(rawAssignments)
    const resolved = []
    const seen = new Set()
    const skipped = []
    let ambiguous = null
    for (const item of assignments) {
      const task = String(item?.task ?? '').trim()
      if (!task) continue
      const requested = String(item?.member ?? '').trim()
      const found = matchMember(group.members, item?.member)
      if (found.ambiguous) { ambiguous = String(item?.member ?? ''); break }
      const member = found.member
      if (!member || member.sessionId === group.sessionId) {
        if (requested) skipped.push(requested)
        continue
      }
      if (seen.has(member.sessionId)) continue
      seen.add(member.sessionId)
      resolved.push({ member, task })
    }
    if (ambiguous) {
      return `成员名「${ambiguous}」有多个同名成员，无法确定派工对象。请改用会话 id，或先在「群聊设置」里把名字改得不重名。`
    }
    if (resolved.length === 0) {
      const skippedLabels = describeSkippedMembers(skipped)
      const skippedText = skippedLabels.length > 0 ? `（${skippedLabels.join('、')}）` : ''
      return `没有匹配的成员${skippedText}。可用成员角色有：${group.members.map((m) => m.displayName).join('、')}。请用 displayName 重新调用 group_dispatch。`
    }

    const abortController = new AbortController()
    const onOuterAbort = () => abortController.abort()
    signal?.addEventListener('abort', onOuterAbort, { once: true })
    if (signal?.aborted) onOuterAbort()
    const run = {
      abortController,
      memberSessionIds: new Set(resolved.map((r) => r.member.sessionId)),
    }
    activeDispatches.set(group.id, run)

    const runOne = async ({ member, task }) => {
      try {
        return await withMemberLock(member.sessionId, async () => {
          if (getArchivedSessionIds().has(String(member.sessionId))) {
            return {
              status: 'failed',
              output: `（成员会话「${member.displayName}」已归档，无法执行派工。请在「群聊设置」中移除该成员或先取消归档。）`,
            }
          }
          let agent
          try {
            agent = await resolveAgentOrThrow(member.sessionId)
          } catch (error) {
            return { status: 'failed', output: `（无法打开成员会话：${error?.message ?? error}）` }
          }

          const ensured = await ensureMemberModel(member, agent, abortController.signal)
          if (ensured.error) {
            return { status: 'failed', output: `（${ensured.error}）` }
          }
          agent = ensured.agent

          let originalPreset = null
          let switched = false
          try {
            // Remember the member session's own preset once, so clearing the group
            // preset later restores it instead of leaving the switched preset behind.
            if (member.sessionPreset === undefined) {
              const own = resolvePreset(agent)
              member.sessionPreset = own
              const refreshed = {
                ...group,
                members: group.members.map((m) =>
                  m.sessionId === member.sessionId ? { ...m, sessionPreset: own } : m),
              }
              try { await persistGroup(refreshed) } catch {}
              const index = group.members.findIndex((m) => m.sessionId === member.sessionId)
              if (index >= 0) group.members[index] = { ...group.members[index], sessionPreset: own }
            }

            originalPreset = member.sessionPreset ?? resolvePreset(agent)
            const desiredPreset = member.agentPreset ?? originalPreset
            if (desiredPreset && originalPreset && desiredPreset !== originalPreset) {
              try {
                await ctx.agentPresets.recompose(agent.ctx, desiredPreset)
                switched = true
              } catch (error) {
                ctx.logger?.warn?.(`[dsh-group-chat] 成员预设切换失败 ${member.displayName}: ${error?.message ?? error}`)
              }
            }

            if (abortController.signal.aborted) return { status: 'failed', output: '（派工已取消）' }
            const message = createUserMessage({
              content: [{ type: 'text', text: buildMemberTaskPrompt(group, member, task) }],
              source: { kind: 'user' },
            })
            const baselineSeq = Number(agent.session.seq ?? 0)
            const waiter = createTurnWaiter(member.sessionId, message.id, baselineSeq, abortController.signal)
            memberContexts.set(member.sessionId, { group, member })
            let onFollowupFailure = (error) => waiter.cancel(new Error(`派工失败：${error?.message ?? error}`))
            try {
              // Only delivery failure settles the waiter; delivery success is not a turn result.
              void Promise.resolve(agent.followup(message)).catch((error) => onFollowupFailure?.(error))
            } catch (error) {
              onFollowupFailure(error)
            }

            try {
              const output = await waiter.promise
              return { status: 'done', output }
            } catch (error) {
              // Stop the member and wait until it is quiet before restoring presets.
              await stopMemberAgent(member.sessionId)
              return { status: 'failed', output: `（执行中断或失败：${error?.message ?? error}）` }
            } finally {
              // Keep consuming late rejections without retaining the waiter or changing its result.
              onFollowupFailure = null
            }
          } finally {
            memberContexts.delete(member.sessionId)
            if (switched && originalPreset) {
              const live = ctx.get?.('agents')?.get?.(member.sessionId) ?? agent
              try { await ctx.agentPresets.recompose(live.ctx, originalPreset) } catch {}
            }
          }
        })
      } catch (error) {
        // One member's unexpected failure must never abort the whole dispatch.
        memberContexts.delete(member.sessionId)
        return { status: 'failed', output: `（派工异常：${error?.message ?? error}）` }
      }
    }

    const work = (async () => {
      const results = await Promise.all(resolved.map(async (entry) => ({
        member: entry.member,
        ...(await runOne(entry)),
      })))
      const done = results.filter((r) => r.status === 'done')
      const failed = results.filter((r) => r.status !== 'done')
      const head = done.length === results.length
        ? `${results.length} 位成员已完成本轮派工。`
        : failed.length === 0
          ? `${results.length} 位成员已完成本轮派工。`
          : `${done.length}/${results.length} 位成员完成，${failed.length} 位未完成（原因见各成员结果）。`
      const body = results.map((r) => `### ${r.member.displayName}\n${r.output}`).join('\n\n')
      const skippedLabels = describeSkippedMembers(skipped)
      const skippedNote = skippedLabels.length > 0
        ? `\n注意：以下成员不在本群名单内，已跳过：${skippedLabels.join('、')}。\n`
        : ''
      return `${head}${skippedNote}以下是他们的结果，请核对并汇总回复用户（如有返工需求可再次调用 group_dispatch）：\n\n${body}`
    })()
    inFlight.add(work)
    try {
      return await work
    } finally {
      inFlight.delete(work)
      signal?.removeEventListener('abort', onOuterAbort)
      activeDispatches.delete(group.id)
    }
  }

  const buildMemberTaskPrompt = (group, member, task) => [
    `【群聊 · ${group.title}｜主持人（项目经理）派给你的任务】`,
    `你的角色：${member.displayName}`,
    `任务：${task}`,
    '请完成该任务并在回复中给出清晰、具体的结果说明，你的最终回复会自动回传给群聊主持人汇总。本会话此前的历史仍可作为参考。',
  ].join('\n\n')

  // ── 会话创建与查询 ────────────────────────────────────────────────────────
  const knownPresets = async () => {
    const presets = await ctx.agentPresets.list().catch(() => [])
    return new Map(presets.map((preset) => [preset.id, preset]))
  }

  const validatePresetId = (presetId, presets) => {
    if (presetId === undefined || presetId === null || presetId === '') return null
    const id = String(presetId)
    const preset = presets.get(id)
    if (!preset) throw new Error(`Agent 预设「${id}」不存在，请重新选择。`)
    if (preset.broken) throw new Error(`Agent 预设「${id}」当前不可用：${preset.broken}`)
    return id
  }

  const getArchivedSessionIds = () => {
    try {
      const ids = ctx.workspaceRegistry?.archivedSessionIds
      return new Set(Array.isArray(ids) ? ids.map(String) : [])
    } catch {
      return new Set()
    }
  }

  /** The host's configured default model selection, when the deployment provides one. */
  const readDefaultModelSelection = () => {
    try {
      const selection = ctx.get?.('agentDefaultModel')?.currentSelection?.()
      if (!selection?.provider || !selection?.model) return null
      return {
        provider: String(selection.provider),
        model: String(selection.model),
        ...(selection.reasoningEffort ? { reasoningEffort: String(selection.reasoningEffort) } : {}),
      }
    } catch {
      return null
    }
  }

  /**
   * Availability of one route under the model-preflight budget.
   * `known: false` without an error means the catalog service is absent;
   * `known: false` with an error means the query failed and must not be read
   * as "available".
   */
  const checkModelAvailability = async (provider, model, signal) => {
    const llm = ctx.get?.('llm')
    if (!llm?.isModelInCatalog) return { known: false }
    const outcome = await withPreflightBudget(
      () => llm.isModelInCatalog(provider, model),
      modelPreflightTimeoutMs,
      signal,
      '模型预检',
    )
    if (!outcome.ok) {
      return { known: false, error: outcome.failed ? `模型预检失败：${outcome.error}` : outcome.error }
    }
    return { known: true, available: Boolean(outcome.value) }
  }

  /**
   * Record the host default model on a freshly created Session.
   * Without this a Session pins whatever request header it first wrote, so a
   * member created while the default was stale keeps an unusable route even
   * after the deployment default changes or the Host restarts.
   */
  const inheritDefaultModel = async (sessionId) => {
    const selection = readDefaultModelSelection()
    if (!selection) return null
    const availability = await checkModelAvailability(selection.provider, selection.model)
    // A failed or unknown query skips the write; group creation still proceeds.
    if (availability.error || (availability.known && !availability.available)) return null
    const written = await withPreflightBudget(
      () => ctx.sessionController.selectModel?.({ sessionId, ...selection }),
      modelPreflightTimeoutMs,
      undefined,
      '模型预检',
    )
    return written.ok ? selection : null
  }

  /** The model an Agent would run with, or null when it has none. */
  const currentModelSelection = (agent) => {
    try {
      const selection = agent?.model?.current?.() ?? null
      if (!selection?.provider || !selection?.model) return null
      return {
        provider: String(selection.provider),
        model: String(selection.model),
        ...(selection.reasoningEffort ? { reasoningEffort: String(selection.reasoningEffort) } : {}),
      }
    } catch {
      return null
    }
  }

  /**
   * Ensure a member Session runs an available model before dispatch.
   * A Session pins the route of its last request header, so a member created
   * while the deployment default was later removed keeps an unusable model.
   * Such a member is switched to the current default; an already usable choice
   * is never rewritten. Returns the (possibly refreshed) agent or an error.
   */
  const ensureMemberModel = async (member, agent, signal) => {
    const label = `成员会话「${member.displayName}」`
    const current = currentModelSelection(agent)
    if (current) {
      const availability = await checkModelAvailability(current.provider, current.model, signal)
      if (availability.error) {
        return { error: `${label}${availability.error}：请稍后重试，或打开该成员会话手动选择模型。` }
      }
      if (!availability.known || availability.available) return { agent }
    }

    const fallback = readDefaultModelSelection()
    if (!fallback) {
      return { error: `${label}没有可用模型，部署也没有可继承的默认模型：请打开该成员会话手动选择模型后重试。` }
    }
    const fallbackAvailability = await checkModelAvailability(fallback.provider, fallback.model, signal)
    if (fallbackAvailability.error) {
      return { error: `${label}${fallbackAvailability.error}：请稍后重试，或打开该成员会话手动选择模型。` }
    }
    if (fallbackAvailability.known && !fallbackAvailability.available) {
      return {
        error: `${label}模型不可用，默认模型 ${fallback.provider}/${fallback.model} 也不可用：请打开该成员会话手动选择模型后重试。`,
      }
    }

    // Writing the current default keeps the saved global default unchanged.
    const written = await withPreflightBudget(
      () => ctx.sessionController.selectModel?.({ sessionId: member.sessionId, ...fallback }),
      modelPreflightTimeoutMs,
      signal,
      '模型预检',
    )
    if (!written.ok) {
      if (written.cancelled) {
        return { error: `${label}${written.error}：请稍后重试，或打开该成员会话手动选择模型。` }
      }
      return {
        error: `${label}模型不可用且无法自动切换到默认模型（${fallback.provider}/${fallback.model}）：${written.error}。请打开该成员会话手动选择模型。`,
      }
    }

    let next = agent
    try { next = await resolveAgentOrThrow(member.sessionId) } catch {}
    const applied = currentModelSelection(next)
    if (!applied) {
      return { error: `${label}模型不可用且无法自动切换到默认模型，请打开该成员会话手动选择模型后重试。` }
    }
    const appliedAvailability = await checkModelAvailability(applied.provider, applied.model, signal)
    if (appliedAvailability.error) {
      return { error: `${label}${appliedAvailability.error}：请稍后重试，或打开该成员会话手动选择模型。` }
    }
    if (appliedAvailability.known && !appliedAvailability.available) {
      return { error: `${label}模型不可用且无法自动切换到默认模型，请打开该成员会话手动选择模型后重试。` }
    }
    return { agent: next }
  }

  const createMemberSession = async (workspaceId, spec = {}, index = 0, created = []) => {
    const agentPreset = spec.agentPreset ? String(spec.agentPreset) : undefined
    const created0 = await ctx.sessionController.create({
      workspaceId,
      ...(agentPreset ? { agentPreset } : {}),
    })
    created.push(created0.sessionId)
    const sessionId = created0.sessionId
    const displayName = String(spec.displayName ?? '').trim() || `成员 ${index + 1}`
    try {
      const agent = await resolveAgentOrThrow(sessionId)
      agent.session.append('session/title', { title: displayName, messageSeqs: [], source: { kind: 'user' } })
    } catch {}
    await inheritDefaultModel(sessionId)
    return { sessionId, displayName, agentPreset: agentPreset ?? null }
  }

  /** Remove sessions created during a failed operation so no orphan remains. */
  const rollbackSessions = async (sessionIds) => {
    for (const sessionId of sessionIds) {
      try { await ctx.workspaceRegistry.deleteSession?.(sessionId) } catch {
        try { await ctx.workspaceRegistry.archiveSession?.(sessionId) } catch {}
      }
    }
  }

  /** Unique display names so按名派工 never becomes ambiguous. */
  const uniqueDisplayName = (name, used) => {
    let candidate = name
    let index = 2
    while (used.has(candidate)) {
      candidate = `${name} (${index++})`
    }
    used.add(candidate)
    return candidate
  }

  const normalizeExistingMembers = async (existingInput, excludeSessionId, used) => {
    const members = []
    const seen = new Set()
    const archivedIds = getArchivedSessionIds()
    for (const item of existingInput) {
      const sessionId = String(item?.sessionId ?? '')
      if (!sessionId || sessionId === excludeSessionId || seen.has(sessionId)) continue
      if (archivedIds.has(sessionId)) {
        const title = await sessionTitle(sessionId)
        throw new Error(`会话「${title}」已归档，无法加入群聊。请先取消归档，或改用未归档的会话。`)
      }
      seen.add(sessionId)
      const rawName = String(item.displayName ?? '').trim() || await sessionTitle(sessionId)
      members.push({
        sessionId,
        displayName: uniqueDisplayName(rawName, used),
        agentPreset: item.agentPreset ? String(item.agentPreset) : null,
      })
    }
    return members
  }

  const createGroup = serialize(async (request) => {
    const title = String(request.title ?? '').trim() || '新群聊'
    const workspaceId = String(request.workspaceId ?? '')
    if (!workspaceId) throw new Error('请先选择工作区')
    const mode = request.mode === 'free' ? 'free' : 'dispatch'
    const presets = await knownPresets()
    const agentPreset = validatePresetId(request.agentPreset, presets)

    const existingInput = Array.isArray(request.existingMembers)
      ? request.existingMembers
      : Array.isArray(request.members)
        ? request.members
        : Array.isArray(request.memberSessionIds)
          ? request.memberSessionIds.map((id) => ({ sessionId: id }))
          : []
    const newInput = Array.isArray(request.newMembers) ? request.newMembers : []
    // Validate every preset before creating anything.
    for (const item of newInput) validatePresetId(item?.agentPreset, presets)

    const created = []
    try {
      const used = new Set()
      const members = await normalizeExistingMembers(existingInput, null, used)
      for (let i = 0; i < newInput.length; i++) {
        const spec = newInput[i] ?? {}
        const created0 = await createMemberSession(workspaceId, spec, members.length, created)
        if (members.some((m) => m.sessionId === created0.sessionId)) continue
        members.push({
          sessionId: created0.sessionId,
          displayName: uniqueDisplayName(created0.displayName, used),
          agentPreset: created0.agentPreset,
        })
      }
      if (members.length < 2) throw new Error('请至少选择或新建 2 个成员角色会话')

      // The group chat Session itself is the moderator (project manager).
      const created0 = await ctx.sessionController.create({
        workspaceId,
        ...(agentPreset ? { agentPreset } : {}),
      })
      created.push(created0.sessionId)
      const agent = await resolveAgentOrThrow(created0.sessionId)
      agent.session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
      await inheritDefaultModel(created0.sessionId)
      const now = Date.now()
      const group = {
        id: randomUUID(),
        sessionId: created0.sessionId,
        title,
        workspaceId,
        mode,
        agentPreset,
        moderatorSessionId: created0.sessionId,
        members,
        createdAt: now,
        updatedAt: now,
      }
      await putGroup(group)
      rememberGroup(group)
      return { group, sessionId: created0.sessionId }
    } catch (error) {
      await rollbackSessions(created)
      throw error
    }
  })

  const updateGroup = serialize(async (request) => {
    const current = groupsById.get(request.groupId) ?? (await readGroups()).find((g) => g.id === request.groupId)
    if (!current) throw new Error('群聊不存在')
    if (isGroupActive(current.id)) throw new Error('群聊正在协作中，请等待本轮完成或先停止。')

    const presets = await knownPresets()
    // Validate everything on a copy; nothing is mutated until the write succeeds.
    const next = { ...current, members: current.members?.map((m) => ({ ...m })) ?? [] }
    if (request.title !== undefined) next.title = String(request.title).trim() || next.title
    if (request.mode === 'dispatch' || request.mode === 'free') next.mode = request.mode
    if (request.agentPreset !== undefined) {
      next.agentPreset = validatePresetId(request.agentPreset, presets)
    }

    const touchesMembers = Array.isArray(request.existingMembers) || Array.isArray(request.members)
      || Array.isArray(request.memberSessionIds) || Array.isArray(request.newMembers)
    const created = []
    if (touchesMembers) {
      const existingInput = Array.isArray(request.existingMembers)
        ? request.existingMembers
        : Array.isArray(request.members)
          ? request.members
          : Array.isArray(request.memberSessionIds)
            ? request.memberSessionIds.map((id) => ({ sessionId: id }))
            : []
      const newInput = Array.isArray(request.newMembers) ? request.newMembers : []
      for (const item of newInput) validatePresetId(item?.agentPreset, presets)
      const used = new Set()
      const members = await normalizeExistingMembers(existingInput, next.sessionId, used)
      try {
        for (let i = 0; i < newInput.length; i++) {
          const spec = newInput[i] ?? {}
          const created0 = await createMemberSession(next.workspaceId, spec, members.length, created)
          if (members.some((m) => m.sessionId === created0.sessionId)) continue
          members.push({
            sessionId: created0.sessionId,
            displayName: uniqueDisplayName(created0.displayName, used),
            agentPreset: created0.agentPreset,
          })
        }
      } catch (error) {
        await rollbackSessions(created)
        throw error
      }
      if (members.length < 2) {
        await rollbackSessions(created)
        throw new Error('请至少保留或新建 2 个成员角色会话')
      }
      next.members = members
    }
    if (!next.members || next.members.length < 2) throw new Error('请至少保留或新建 2 个成员角色会话')

    // Keep each member's remembered session preset so clearing the group preset
    // restores the member's own preset.
    for (const member of next.members) {
      const previous = current.members?.find((m) => m.sessionId === member.sessionId)
      if (previous?.sessionPreset !== undefined) member.sessionPreset = previous.sessionPreset
    }

    next.updatedAt = Date.now()
    try {
      await putGroup(next)
    } catch (error) {
      await rollbackSessions(created)
      throw error
    }
    if (next.title !== current.title) {
      try {
        const agent = await resolveAgentOrThrow(next.sessionId)
        agent.session.append('session/title', { title: next.title, messageSeqs: [], source: { kind: 'user' } })
      } catch {}
    }
    if (next.agentPreset !== current.agentPreset) {
      try {
        const agent = await resolveAgentOrThrow(next.sessionId)
        await ctx.agentPresets.recompose(agent.ctx, next.agentPreset ?? undefined)
      } catch {}
    }
    rememberGroup(next)
    return { group: next }
  })

  const deleteGroup = serialize(async (groupIdInput) => {
    const groupId = readGroupId(groupIdInput)
    const group = groupsById.get(groupId)
    if (!group) throw new Error('群聊不存在或已被删除。')
    if (isGroupActive(group.id)) throw new Error('群聊正在协作中，请先停止本轮再删除。')
    await unit.deleteRecord('groups', group.id)
    forgetGroup(group)
    try { await ctx.workspaceRegistry.archiveSession?.(group.sessionId) } catch {}
    return { deleted: true }
  })

  const sendMessage = async (request) => {
    const text = String(request?.text ?? '').trim()
    if (!text) throw new Error('消息不能为空')
    const group = groupsById.get(readGroupId(request?.groupId))
    if (!group) throw new Error('群聊不存在')
    await ctx.sessionController.prompt({
      sessionId: group.sessionId,
      requestId: randomUUID(),
      mode: 'queue',
      content: [{ type: 'text', text }],
    }, new AbortController().signal)
    return { accepted: true }
  }

  const stopRun = async (groupIdInput) => {
    const group = groupsById.get(readGroupId(groupIdInput))
    if (!group) return { stopped: false }
    try { ctx.sessionController.cancel?.({ sessionId: group.sessionId }) } catch {}
    const run = activeDispatches.get(group.id)
    if (run) {
      run.abortController.abort()
      for (const sessionId of run.memberSessionIds) {
        try { ctx.sessionController.cancel?.({ sessionId }) } catch {}
      }
    }
    return { stopped: true }
  }

  const catalog = async (request = {}) => {
    const [groups, presets] = await Promise.all([
      readGroups(),
      ctx.agentPresets.list().catch(() => []),
    ])
    for (const group of groups) rememberGroup(group)
    const workspaces = (ctx.workspaceRegistry.list?.() ?? []).map((w) => ({ id: w.id, title: w.title }))
    const requestedWorkspace = request?.workspaceId ? String(request.workspaceId) : ''
    let sessions = []
    let workspaceBySession = {}
    if (requestedWorkspace) {
      const visible = await ctx.sessionController.list({}, undefined).catch(() => null)
      const summaries = visible?.items ?? []
      const groupSessionIds = new Set(groups.map((g) => g.sessionId))
      const archivedIds = getArchivedSessionIds()
      const keepIds = new Set(Array.isArray(request?.includeSessionIds) ? request.includeSessionIds.map(String) : [])
      const inWorkspace = summaries.filter((item) =>
        !groupSessionIds.has(item.sessionId)
        && !archivedIds.has(String(item.sessionId))
        && item.archived !== true
        && !item.parentSessionId
        && (!item.blank || keepIds.has(item.sessionId))
        && (ctx.workspaceRegistry.resolveBySession?.(item.sessionId)?.id ?? null) === requestedWorkspace)
      const titles = await mapLimit(inWorkspace, 6, (item) => sessionTitle(item.sessionId))
      sessions = inWorkspace.map((item, idx) => ({
        id: item.sessionId,
        title: titles[idx],
        cwd: item.cwd ?? null,
      }))
      workspaceBySession = Object.fromEntries(sessions.map((s) => [s.id, requestedWorkspace]))
    }
    return {
      groups: groups.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).map((g) => ({
        id: g.id,
        sessionId: g.sessionId,
        title: g.title,
        workspaceId: g.workspaceId,
        mode: g.mode,
        agentPreset: g.agentPreset ?? null,
        memberCount: g.members?.length ?? 0,
        updatedAt: g.updatedAt,
        active: isGroupActive(g.id),
      })),
      workspaces,
      sessions,
      presets: presets.map((preset) => ({
        id: preset.id,
        name: preset.name ?? preset.id,
        description: preset.description ?? '',
        broken: preset.broken ?? null,
      })),
      workspaceBySession,
    }
  }

  const getGroup = async (groupIdInput) => {
    const groupId = readGroupId(groupIdInput)
    const group = groupsById.get(groupId) ?? (await readGroups()).find((g) => g.id === groupId)
    if (!group) return null
    rememberGroup(group)
    return { group, active: isGroupActive(group.id) }
  }

  const groupForSession = (request = {}) => {
    const sessionId = String(request?.sessionId ?? '')
    const group = groupsBySession.get(sessionId)
    if (!group) return { group: null, active: false }
    return {
      group: {
        id: group.id,
        sessionId: group.sessionId,
        title: group.title,
        mode: group.mode,
        agentPreset: group.agentPreset ?? null,
        workspaceId: group.workspaceId,
        memberCount: group.members?.length ?? 0,
        updatedAt: group.updatedAt,
      },
      active: isGroupActive(group.id),
    }
  }

  const engine = {
    catalog,
    getGroup,
    groupForSession,
    createGroup,
    updateGroup,
    deleteGroup,
    sendMessage,
    stopRun,
    groupBySessionId,
    dispatchTasks,
    async dispose() {
      for (const run of activeDispatches.values()) {
        run.abortController.abort()
        for (const sessionId of run.memberSessionIds) {
          try { ctx.sessionController.cancel?.({ sessionId }) } catch {}
        }
      }
      await Promise.allSettled([...inFlight])
    },
  }
  return engine
}

export async function apply(ctx) {
  let engine = null
  registerToolDefinitions(ctx, () => engine)
  const backend = ctx.storage?.backend?.get?.('json')
  if (!backend?.kv) {
    ctx.logger?.warn?.('[dsh-group-chat] 未找到 json storage backend，插件未启用')
    return
  }
  const unit = await backend.kv.open({
    name: UNIT_NAME,
    version: 1,
    tables: ['groups'],
    hasGlobal: false,
    layout: 'single',
  })
  engine = await createEngine(ctx, unit)
  new GroupChatRuntime(ctx, engine)
  const disposeTypert = ctx.typert.register(TYPERT_MANIFEST)
  return async () => {
    await disposeTypert()
    await engine.dispose()
    await unit.close()
  }
}
