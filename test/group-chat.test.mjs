import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { createEngine, describeSkippedMembers, registerToolDefinitions } from '../index.js'
import { makeMockCtx, makeUnit, makeAgent, tick } from './mocks.mjs'

/** Build an engine plus its tool registry for a mocked context. */
async function setup(options = {}) {
  const ctx = makeMockCtx(options)
  const unit = makeUnit()
  const engine = await createEngine(ctx, unit)
  registerToolDefinitions(ctx, () => engine)
  return { ctx, unit, engine }
}

const turn = (ctx, agent, messageId, text, turnNo) => {
  const push = (type, data) => {
    const event = { type, seq: agent.events.length, time: Date.now(), data }
    agent.events.push(event)
    ctx.emitRaw(agent, event)
  }
  push('turn/start', { turn: turnNo })
  push('user/message', { id: messageId })
  push('assistant/message', { turn: turnNo, message: { content: [{ type: 'text', text }] } })
  push('turn/end', { turn: turnNo, reason: { kind: 'completed' } })
}

// ── 1. Remote 参数契约 ─────────────────────────────────────────────────────

test('deleteGroup accepts { groupId } and reports deleted:true; unknown ids return deleted:false', async () => {
  const { ctx, engine } = await setup()
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: 'A' }, { displayName: 'B' }],
  })
  const res = await engine.deleteGroup({ groupId: created.group.id })
  assert.deepEqual(res, { deleted: true })
  assert.equal(engine.groupBySessionId(created.sessionId), null)
  assert.ok(ctx.deletedSessions.includes(created.sessionId), '群聊会话被归档')

  // A bare-string call is a contract violation: must not pretend to succeed.
  const bad = await engine.deleteGroup('123').catch((e) => ({ error: String(e.message) }))
  assert.ok(bad.deleted === false || bad.error, `裸字符串参数不得被当作成功：${JSON.stringify(bad)}`)

  const unknown = await engine.deleteGroup({ groupId: 'missing' }).catch((e) => ({ error: e.message }))
  assert.ok(unknown.deleted === false || unknown.error, '不存在的群不得返回成功')
})

test('stopRun accepts { groupId } and cancels the group session', async () => {
  const { ctx, engine } = await setup()
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: 'A' }, { displayName: 'B' }],
  })
  const res = await engine.stopRun({ groupId: created.group.id })
  assert.deepEqual(res, { stopped: true })
  assert.ok(ctx.canceledSessions.includes(created.sessionId))

  const unknown = await engine.stopRun({ groupId: 'missing' })
  assert.deepEqual(unknown, { stopped: false })
})

// ── 2. 编辑弹窗回填：读取/编辑不得静默覆盖字段 ─────────────────────────────

test('editing only a title keeps mode and preset; a read never mutates fields', async () => {
  const { engine } = await setup()
  const created = await engine.createGroup({
    title: '项目组', workspaceId: 'ws-1', mode: 'free', agentPreset: 'minimal',
    newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
  })
  const read = await engine.getGroup({ groupId: created.group.id })
  assert.equal(read.group.title, '项目组')
  assert.equal(read.group.mode, 'free')
  assert.equal(read.group.agentPreset, 'minimal')

  // Simulate what the form sends when fields were not touched.
  const updated = await engine.updateGroup({
    groupId: created.group.id,
    title: read.group.title,
    mode: read.group.mode,
    agentPreset: read.group.agentPreset,
  })
  assert.equal(updated.group.title, '项目组')
  assert.equal(updated.group.mode, 'free')
  assert.equal(updated.group.agentPreset, 'minimal')

  // A bare title-only update must not reset other fields either.
  const renamed = await engine.updateGroup({ groupId: created.group.id, title: '新项目群' })
  assert.equal(renamed.group.mode, 'free')
  assert.equal(renamed.group.agentPreset, 'minimal')
})

// ── 3. waitForTurn 泄漏与清理 ──────────────────────────────────────────────

test('a synchronous followup failure cancels the waiter and raises no unhandled rejection', async () => {
  const rejections = []
  const onRejection = (reason) => rejections.push(String(reason?.message ?? reason))
  process.on('unhandledRejection', onRejection)
  try {
    const { ctx, engine } = await setup()
    const created = await engine.createGroup({
      title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: 'A' }, { displayName: 'B' }],
    })
    const members = created.group.members.map((m) => ctx.agents.get(m.sessionId))
    for (const m of members) m.failFollowup = true

    const output = await ctx.tools.group_dispatch.execute(
      { assignments: [{ member: 'A', task: 'x' }, { member: 'B', task: 'y' }] },
      { agent: { id: created.sessionId }, signal: new AbortController().signal },
    )
    assert.match(output, /派工失败/)
    assert.doesNotMatch(output, /2 位成员已完成本轮派工/)
    assert.ok(members.every((m) => ctx.canceledSessions.includes(m.id)), '取消/失败时停止成员 Agent')
    await tick(20)
    assert.deepEqual(rejections, [], '没有未处理的 Promise 拒绝')
    assert.equal(engine.groupBySessionId(created.sessionId).activeDispatches, undefined)
    assert.doesNotMatch(
      ctx.systemPrompt.sectionDefinition.text({ session: members[0].session }),
      /成员任务/,
      'followup 同步失败后不残留成员任务上下文',
    )
  } finally {
    process.off('unhandledRejection', onRejection)
  }
})

test('a mixed round reports partial completion instead of claiming everyone finished', async () => {
  const { ctx, engine } = await setup()
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: 'A' }, { displayName: 'B' }],
  })
  const [a, b] = created.group.members.map((m) => ctx.agents.get(m.sessionId))
  a.followup = function(message) {
    a.prompts.push(message.content[0].text)
    setTimeout(() => {
      turn(ctx, a, message.id, 'A 完成了', (a.turnCounter = (a.turnCounter ?? 0) + 1))
    }, 10)
  }
  b.failFollowup = true

  const output = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: 'A', task: 'x' }, { member: 'B', task: 'y' }] },
    { agent: { id: created.sessionId }, signal: new AbortController().signal },
  )
  assert.match(output, /1\/2 位成员完成/)
  assert.match(output, /A 完成了/)
})

test('a turn belonging to someone else is not taken as our dispatch result', async () => {
  const { ctx, engine } = await setup()
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: 'A' }, { displayName: 'B' }],
  })
  const a = ctx.agents.get(created.group.members[0].sessionId)
  const c = ctx

  // Build the member turn sequence manually to emulate an already-running turn.
  const events = (type, data) => {
    const event = { type, seq: a.events.length, time: Date.now(), data }
    a.events.push(event)
    c.emitRaw(a, event)
  }
  a.followup = (message) => {
    // Foreign turn 1 finishes with someone else's answer; our message arrives later in turn 2.
    setTimeout(() => {
      events('turn/start', { turn: 1 })
      events('user/message', { id: 'someone-else' })
      events('assistant/message', { turn: 1, message: { content: [{ type: 'text', text: '别人的答案' }] } })
      events('turn/end', { turn: 1, reason: { kind: 'completed' } })
      setTimeout(() => {
        events('turn/start', { turn: 2 })
        events('user/message', message)
        events('assistant/message', { turn: 2, message: { content: [{ type: 'text', text: '我们的答案' }] } })
        events('turn/end', { turn: 2, reason: { kind: 'completed' } })
      }, 20)
    }, 5)
  }

  const output = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: 'A', task: 'x' }] },
    { agent: { id: created.sessionId }, signal: new AbortController().signal },
  )
  assert.match(output, /我们的答案/)
  assert.doesNotMatch(output, /别人的答案/)
})

test('a timeout stops the member, restores its preset, and leaves no timer or rejection behind', async () => {
  const rejections = []
  const onRejection = (reason) => rejections.push(String(reason?.message ?? reason))
  process.on('unhandledRejection', onRejection)
  try {
    const ctx = makeMockCtx()
    // Short timeout for the test only; production defaults to 30 minutes.
    const engine = await createEngine(ctx, makeUnit(), { memberTimeoutMs: 30 })
    registerToolDefinitions(ctx, () => engine)

    // Member session's own preset is 'standard', the group preset is 'minimal'.
    const created = await engine.createGroup({
      title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: 'A', agentPreset: 'minimal' }, { displayName: 'B' }],
    })
    const member = ctx.agents.get(created.group.members[0].sessionId)
    member.ctx.presetId = 'standard'
    member.autoTurn = false // starts its turn but never finishes

    const output = await ctx.tools.group_dispatch.execute(
      { assignments: [{ member: 'A', task: '长任务' }] },
      { agent: { id: created.sessionId }, signal: new AbortController().signal },
    )
    assert.match(output, /未完成（原因见各成员结果）/)
    assert.doesNotMatch(output, /已完成本轮派工。/)
    assert.ok(ctx.canceledSessions.includes(member.id), '超时调用 sessionController.cancel 停止成员')
    assert.equal(member.ctx.presetId, 'standard', '停稳后恢复原预设')
    await tick(50)
    assert.deepEqual(rejections, [], '超时后无未处理的 Promise 拒绝')
  } finally {
    process.off('unhandledRejection', onRejection)
  }
})

test('an external cancel stops the member and does not produce a fake completed result', async () => {
  const { ctx, engine } = await setup()
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: 'A' }, { displayName: 'B' }],
  })
  const member = ctx.agents.get(created.group.members[0].sessionId)
  member.autoTurn = false
  const abort = new AbortController()
  const pending = ctx.tools.group_dispatch.execute(
    { assignments: [{ member: 'A', task: 'x' }] },
    { agent: { id: created.sessionId }, signal: abort.signal },
  )
  await tick(5)
  abort.abort()
  const output = await pending
  assert.match(output, /已取消/)
  assert.doesNotMatch(output, /已完成本轮派工。/)
  assert.ok(ctx.canceledSessions.includes(member.id), '外层取消时停止成员 Agent')
})

test('clearing the group agentPreset restores the session default preset', async () => {
  const { ctx, engine } = await setup()
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', agentPreset: 'minimal',
    newMembers: [{ displayName: 'A' }, { displayName: 'B' }],
  })
  const groupAgent = ctx.agents.get(created.sessionId)
  assert.equal(groupAgent.ctx.presetId, 'minimal', '建群时应用指定预设')

  const updated = await engine.updateGroup({ groupId: created.group.id, agentPreset: null })
  assert.equal(updated.group.agentPreset, null)
  assert.equal(groupAgent.ctx.presetId, undefined, '清空预设后 live Agent 恢复默认预设')
  assert.equal(ctx.recomposed.at(-1), undefined, '调用了 recompose(ctx, undefined)')
})

test('a failed updateGroup keeps memory and storage unchanged and rolls back new sessions', async () => {
  const { ctx, unit, engine } = await setup()
  const created = await engine.createGroup({
    title: '原名', workspaceId: 'ws-1', mode: 'free', agentPreset: 'minimal',
    newMembers: [{ displayName: 'A' }, { displayName: 'B' }],
  })
  const before = structuredClone(unit.tables.groups[created.group.id])
  const createdCount = ctx.createdSessions.length

  await assert.rejects(
    engine.updateGroup({
      groupId: created.group.id,
      title: '被污染的标题',
      mode: 'dispatch',
      agentPreset: null,
      existingMembers: [],
      newMembers: [{ displayName: '孤儿' }],
    }),
    /至少保留或新建 2 个/,
  )

  assert.equal(ctx.createdSessions.length, createdCount + 1, '新建了 1 个成员会话')
  assert.ok(ctx.deletedSessions.includes(ctx.createdSessions.at(-1)), '失败后回滚新建会话，不留孤儿')
  assert.deepEqual(unit.tables.groups[created.group.id], before, '磁盘快照未被污染')
  const after = await engine.getGroup({ groupId: created.group.id })
  assert.equal(after.group.title, '原名')
  assert.equal(after.group.mode, 'free')
  assert.equal(after.group.agentPreset, 'minimal')
  assert.equal(after.group.members.length, 2)
})

test('a failed createGroup rolls back the member session it already created', async () => {
  const { ctx, engine } = await setup()
  const createdBefore = ctx.createdSessions.length
  await assert.rejects(
    engine.createGroup({ title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '独苗' }] }),
    /至少选择或新建 2 个/,
  )
  assert.equal(ctx.createdSessions.length, createdBefore + 1)
  assert.ok(ctx.deletedSessions.includes(ctx.createdSessions.at(-1)), '回滚已创建的成员会话')
})

test('duplicate display names are disambiguated and @-prefixed names dispatch correctly', async () => {
  const { ctx, engine } = await setup({ autoTurn: true })
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1',
    newMembers: [{ displayName: '开发' }, { displayName: '开发' }],
  })
  const names = created.group.members.map((m) => m.displayName)
  assert.deepEqual(names, ['开发', '开发 (2)'], '同名成员自动消歧')

  const second = ctx.agents.get(created.group.members[1].sessionId)
  const output = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: '@开发 (2)', task: '处理任务' }] },
    { agent: { id: created.sessionId }, signal: new AbortController().signal },
  )
  assert.match(output, /1 位成员已完成本轮派工/)
  assert.equal(ctx.agents.get(created.group.members[0].sessionId).prompts.length, 0, '未误派给第一个同名成员')
  assert.equal(second.prompts.length, 1, '按 @ 前缀与消歧名派给第二个成员')
})

test('group_dispatch schema marks assignments/member/task required and tolerates stringified arrays', async () => {
  const { ctx, engine } = await setup({ autoTurn: true })
  const parameters = ctx.tools.group_dispatch.parameters
  assert.deepEqual(parameters.required, ['assignments'], 'assignments 为必填')
  const arrayBranch = parameters.properties.assignments.oneOf.find((b) => b.type === 'array')
  const stringBranch = parameters.properties.assignments.oneOf.find((b) => b.type === 'string')
  assert.ok(arrayBranch && stringBranch, '同时接受数组与字符串形式')
  assert.deepEqual(arrayBranch.items.required, ['member', 'task'], '派工项必填 member 与 task')

  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1',
    newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
  })
  const exec = { agent: { id: created.sessionId } }
  const dev = ctx.agents.get(created.group.members[0].sessionId)

  // The exact shape that used to fail in session-d7104665:
  // {"assignments": "[{\"member\":\"开发\",\"task\":\"...\"}]"}
  const output = await ctx.tools.group_dispatch.execute({
    assignments: JSON.stringify([{ member: '开发', task: '修复列表枚举' }]),
  }, exec)
  assert.match(output, /1 位成员已完成本轮派工/)
  assert.equal(dev.prompts.length, 1, '字符串形式的 JSON 数组被解析并派工成功')

  await assert.rejects(
    ctx.tools.group_dispatch.execute({}, exec),
    /assignments.*required|required.*assignments/,
    '缺少 assignments 时按 schema 拒绝',
  )
})

// ── 归档会话不得进入候选与群成员 ─────────────────────────────────────────────

test('catalog excludes archived sessions even when requested via includeSessionIds', async () => {
  const { ctx, engine } = await setup()
  const existing = await engine.createGroup({
    title: '已有群', workspaceId: 'ws-1', newMembers: [{ displayName: 'A' }, { displayName: 'B' }],
  })
  ctx.sessionController.list = async () => ({
    items: [
      { sessionId: 'normal-1', blank: false },
      { sessionId: 'arch-1', blank: false },
      { sessionId: 'arch-keep', blank: true },
      { sessionId: existing.sessionId, blank: false },
      { sessionId: 'child-1', parentSessionId: 'normal-1', blank: false },
    ],
  })
  ctx.workspaceRegistry.archivedSessionIds = ['arch-1', 'arch-keep']

  const result = await engine.catalog({ workspaceId: 'ws-1', includeSessionIds: ['arch-keep'] })
  assert.deepEqual(result.sessions.map((s) => s.id), ['normal-1'], '只返回未归档的非子代理/非群聊会话')
})

test('createGroup and updateGroup reject archived member sessions', async () => {
  const { ctx, engine, unit } = await setup()
  const valid = await engine.createGroup({
    title: '原群', workspaceId: 'ws-1', newMembers: [{ displayName: '甲' }, { displayName: '乙' }],
  })
  ctx.workspaceRegistry.archivedSessionIds = ['arch-9']

  await assert.rejects(
    engine.createGroup({
      title: '新群', workspaceId: 'ws-1',
      existingMembers: [{ sessionId: 'arch-9' }, { sessionId: valid.group.members[0].sessionId }],
    }),
    /已归档/,
  )
  await assert.rejects(
    engine.createGroup({ title: '新群2', workspaceId: 'ws-1', memberSessionIds: ['arch-9'] }),
    /已归档/,
  )
  await assert.rejects(
    engine.updateGroup({
      groupId: valid.group.id,
      members: [...valid.group.members, { sessionId: 'arch-9' }],
    }),
    /已归档/,
  )

  const stored = Object.values(unit.tables.groups)
  assert.equal(stored.length, 1, '失败的建群/编辑不得写入群记录')
  assert.equal(engine.groupBySessionId(valid.sessionId).title, '原群')
})

test('dispatching skips an archived existing member with a clear message while others finish', async () => {
  const { ctx, engine } = await setup({ autoTurn: true })
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
  })
  const [dev, tester] = created.group.members.map((m) => m.sessionId)
  ctx.workspaceRegistry.archivedSessionIds = [dev]

  const exec = { agent: { id: created.sessionId }, signal: new AbortController().signal }
  const both = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: '开发', task: '改代码' }, { member: '测试', task: '跑测试' }] },
    exec,
  )
  assert.match(both, /1\/2 位成员完成/)
  assert.match(both, /已归档/)
  assert.equal(ctx.agents.get(dev).prompts.length, 0, '不向已归档成员下发消息')
  assert.equal(ctx.agents.get(tester).prompts.length, 1, '未归档成员照常收到派工')

  const onlyArchived = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: '开发', task: '再试一次' }] },
    exec,
  )
  assert.match(onlyArchived, /已归档/, '单独派给已归档成员时也给出明确原因而非卡死')
})

test('a turn/end blocked before user/message fails fast, leaves no timer, and lets other members finish', async () => {
  const rejections = []
  const onRejection = (reason) => rejections.push(String(reason?.message ?? reason))
  process.on('unhandledRejection', onRejection)

  // Track outstanding timers so we can prove the 30-minute timeout was cleared.
  const liveTimers = new Set()
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  globalThis.setTimeout = (fn, ms, ...args) => {
    const handle = origSetTimeout((...cbArgs) => {
      liveTimers.delete(handle)
      fn(...cbArgs)
    }, ms, ...args)
    liveTimers.add(handle)
    return handle
  }
  globalThis.clearTimeout = (handle) => {
    liveTimers.delete(handle)
    return origClearTimeout(handle)
  }

  try {
    const { ctx, engine } = await setup({ autoTurn: true })
    const created = await engine.createGroup({
      title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: 'A' }, { displayName: 'B' }],
    })
    const a = ctx.agents.get(created.group.members[0].sessionId)
    // Simulate a pre-step gate rejecting the turn: turn/start + turn/end(blocked),
    // and never the expected user/message.
    a.followup = () => {
      const push = (type, data) => {
        const event = { type, seq: a.events.length, time: Date.now(), data }
        a.events.push(event)
        ctx.emitRaw(a, event)
      }
      push('turn/start', { turn: 1 })
      push('turn/end', { turn: 1, reason: { kind: 'blocked' } })
    }

    const startedAt = Date.now()
    const output = await ctx.tools.group_dispatch.execute(
      { assignments: [{ member: 'A', task: '会被拦截' }, { member: 'B', task: '正常执行' }] },
      { agent: { id: created.sessionId }, signal: new AbortController().signal },
    )
    const elapsed = Date.now() - startedAt

    assert.ok(elapsed < 2000, `应立即失败返回而非空等超时（实际耗时 ${elapsed}ms）`)
    assert.match(output, /1\/2 位成员完成/)
    assert.match(output, /未完成（原因见各成员结果）/)
    assert.match(output, /回合被拦截未执行（blocked）/)
    assert.match(output, /reply from s-created-/, '未受拦截的正常成员照常完成')
    await tick(50)
    assert.equal(liveTimers.size, 0, 'waiter 的定时器与后续延迟定时器均已清理')
    assert.deepEqual(rejections, [], '没有未处理的 Promise 拒绝')
  } finally {
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
    process.off('unhandledRejection', onRejection)
  }
})

// ── 成员模型/agent 不可用与异常收尾 ─────────────────────────────────────────

/** Track timers and unhandled rejections around one test body. */
async function withTimerAudit(fn) {
  const rejections = []
  const liveTimers = new Set()
  const delays = []
  const onRejection = (reason) => rejections.push(String(reason?.message ?? reason))
  process.on('unhandledRejection', onRejection)
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  globalThis.setTimeout = (cb, ms, ...args) => {
    delays.push(ms)
    const handle = origSetTimeout((...cbArgs) => {
      liveTimers.delete(handle)
      cb(...cbArgs)
    }, ms, ...args)
    liveTimers.add(handle)
    return handle
  }
  globalThis.clearTimeout = (handle) => {
    liveTimers.delete(handle)
    return origClearTimeout(handle)
  }
  try {
    await fn({ rejections, liveTimers, delays })
  } finally {
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
    process.off('unhandledRejection', onRejection)
  }
}

const pushEvent = (ctx, agent, type, data) => {
  const event = { type, seq: agent.events.length, time: Date.now(), data }
  agent.events.push(event)
  ctx.emitRaw(agent, event)
}

test('a member whose model is unavailable fails fast on turn/end error and other members finish', async () => {
  await withTimerAudit(async ({ rejections, liveTimers }) => {
    const { ctx, engine } = await setup({ autoTurn: true })
    const created = await engine.createGroup({
      title: '群', workspaceId: 'ws-1',
      newMembers: [{ displayName: '开发', agentPreset: 'minimal' }, { displayName: '测试' }],
    })
    const dev = ctx.agents.get(created.group.members[0].sessionId)
    dev.session.header.agentPreset = 'standard'
    dev.ctx.presetId = 'standard'
    dev.autoTurn = false
    // Host contract for an invalid model: turn/start + turn/end(error), no user/message.
    dev.followup = () => {
      pushEvent(ctx, dev, 'turn/start', { turn: 1 })
      pushEvent(ctx, dev, 'turn/end', {
        turn: 1,
        reason: {
          kind: 'error',
          error: { message: 'pi-ai provider "magpie" has no configured model "group/small-auto-failover"', code: 'UNKNOWN_MODEL' },
        },
      })
    }

    const startedAt = Date.now()
    const output = await ctx.tools.group_dispatch.execute(
      { assignments: [{ member: '开发', task: '改代码' }, { member: '测试', task: '跑测试' }] },
      { agent: { id: created.sessionId }, signal: new AbortController().signal },
    )
    const elapsed = Date.now() - startedAt

    assert.ok(elapsed < 2000, `应立即返回而非空等超时（实际耗时 ${elapsed}ms）`)
    assert.match(output, /1\/2 位成员完成/)
    assert.match(output, /回合被拦截未执行（error）：pi-ai provider "magpie" has no configured model/)
    assert.match(output, /reply from s-created-/, '未受影响的成员照常完成')
    assert.equal(dev.ctx.presetId, 'standard', '失败路径恢复成员原预设')
    assert.doesNotMatch(
      ctx.systemPrompt.sectionDefinition.text({ session: dev.session }),
      /成员任务/,
      '失败后不残留成员任务上下文',
    )
    await tick(50)
    assert.equal(liveTimers.size, 0, 'waiter 的定时器均已清理')
    assert.deepEqual(rejections, [], '没有未处理的 Promise 拒绝')
  })
})

test('an async followup rejection fails that member fast without unhandled rejection and other members finish', async () => {
  await withTimerAudit(async ({ rejections, liveTimers }) => {
    const { ctx, engine } = await setup({ autoTurn: true })
    const created = await engine.createGroup({
      title: '群', workspaceId: 'ws-1',
      newMembers: [{ displayName: '开发', agentPreset: 'minimal' }, { displayName: '测试' }],
    })
    const dev = ctx.agents.get(created.group.members[0].sessionId)
    dev.session.header.agentPreset = 'standard'
    dev.ctx.presetId = 'standard'
    dev.followup = () => Promise.reject(new Error('model group/small-auto-failover is unavailable'))

    const startedAt = Date.now()
    const output = await ctx.tools.group_dispatch.execute(
      { assignments: [{ member: '开发', task: '改代码' }, { member: '测试', task: '跑测试' }] },
      { agent: { id: created.sessionId }, signal: new AbortController().signal },
    )
    const elapsed = Date.now() - startedAt

    assert.ok(elapsed < 2000, `异步 followup 拒绝应立即失败（实际耗时 ${elapsed}ms）`)
    assert.match(output, /1\/2 位成员完成/)
    assert.match(output, /派工失败：model group\/small-auto-failover is unavailable/)
    assert.match(output, /reply from s-created-/, '其他成员照常完成')
    assert.ok(ctx.canceledSessions.includes(dev.id), '失败时停止该成员 Agent')
    assert.equal(dev.ctx.presetId, 'standard', '异步 followup 失败后恢复原预设')
    assert.doesNotMatch(
      ctx.systemPrompt.sectionDefinition.text({ session: dev.session }),
      /成员任务/,
      '失败后不残留成员任务上下文',
    )
    await tick(50)
    assert.equal(liveTimers.size, 0, 'waiter 的定时器均已清理')
    assert.deepEqual(rejections, [], '没有未处理的 Promise 拒绝')
  })
})

for (const outcome of ['timeout', 'abort', 'completed']) {
  test(`pending followup does not block ${outcome} or retain dispatch resources`, { timeout: 2000 }, async (t) => {
    await withTimerAudit(async ({ rejections, liveTimers }) => {
      const ctx = makeMockCtx({ autoTurn: true })
      const engine = await createEngine(ctx, makeUnit(), { memberTimeoutMs: outcome === 'timeout' ? 30 : 1000 })
      const { group } = await engine.createGroup({
        workspaceId: 'ws-1', newMembers: [{ displayName: 'A', agentPreset: 'minimal' }, { displayName: 'B' }],
      })
      const [a, b] = group.members.map((member) => ctx.agents.get(member.sessionId))
      a.session.header.agentPreset = a.ctx.presetId = 'standard'
      const outer = new AbortController()
      const signals = new Set()
      const addEventListener = AbortSignal.prototype.addEventListener
      t.mock.method(AbortSignal.prototype, 'addEventListener', function (type, ...args) {
        if (type === 'abort') signals.add(this)
        return addEventListener.call(this, type, ...args)
      })

      let rejectLate
      let dispatches = 0
      const pendingDelivery = new Promise((_, reject) => { rejectLate = reject })
      const normalFollowup = a.followup
      a.followup = (message) => {
        dispatches++
        assert.equal(a.ctx.presetId, 'minimal')
        if (outcome === 'completed') normalFollowup(message)
        // Wait for B's normal turn before aborting the shared dispatch.
        if (outcome === 'abort') setImmediate(() => outer.abort())
        return pendingDelivery
      }

      const output = await engine.dispatchTasks(group, [
        { member: 'A', task: 'pending delivery' }, { member: 'B', task: 'normal delivery' },
      ], outer.signal)

      assert.equal(dispatches, 1, '只下发一次，无须兑现 followup Promise 就已返回')
      assert.ok(output.includes(`reply from ${b.id}`))
      if (outcome === 'completed') {
        assert.match(output, /2 位成员已完成/)
        assert.deepEqual(ctx.canceledSessions, [])
      } else {
        assert.match(output, /1\/2 位成员完成/)
        assert.match(output, outcome === 'timeout' ? /成员执行超时/ : /已取消/)
        assert.deepEqual(ctx.canceledSessions, [a.id], '只停止尚未完成的成员')
      }
      assert.equal(a.ctx.presetId, 'standard')
      assert.doesNotMatch(ctx.systemPrompt.sectionDefinition.text({ session: a.session }), /成员任务/)
      assert.equal(liveTimers.size, 0)
      assert.ok(signals.has(outer.signal) && signals.size >= 2)
      for (const signal of signals) assert.deepEqual(getEventListeners(signal, 'abort'), [])

      if (outcome !== 'timeout') rejectLate(new Error('late delivery failure'))
      // Reusing the member verifies the group and per-member locks are released.
      a.followup = normalFollowup
      assert.match(await engine.dispatchTasks(group, [{ member: 'A', task: 'next round' }]), /1 位成员已完成/)
      await tick(0)
      assert.equal(liveTimers.size, 0)
      assert.deepEqual(rejections, [])
      assert.deepEqual(ctx.canceledSessions, outcome === 'completed' ? [] : [a.id])
    })
  })
}

test('resolveAgent failures (thrown or returned error) only fail that member', async () => {
  const { ctx, engine } = await setup({ autoTurn: true })
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
  })
  const devId = created.group.members[0].sessionId
  const originalResolve = ctx.sessionController.resolveAgent
  let mode = 'throw'
  ctx.sessionController.resolveAgent = async (sessionId) => {
    if (sessionId === devId) {
      if (mode === 'throw') throw new Error('session unavailable: model disabled')
      return { error: { message: 'session is disposed' } }
    }
    return originalResolve.call(ctx.sessionController, sessionId)
  }
  const exec = { agent: { id: created.sessionId }, signal: new AbortController().signal }

  const first = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: '开发', task: '改代码' }, { member: '测试', task: '跑测试' }] },
    exec,
  )
  assert.match(first, /1\/2 位成员完成/)
  assert.match(first, /无法打开成员会话：session unavailable: model disabled/)
  assert.match(first, /reply from s-created-/, '其他成员照常完成')

  mode = 'return-error'
  const second = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: '开发', task: '改代码' }, { member: '测试', task: '跑测试' }] },
    exec,
  )
  assert.match(second, /1\/2 位成员完成/)
  assert.match(second, /无法打开成员会话：session is disposed/)
  assert.match(second, /reply from s-created-/, '其他成员照常完成')
})

test('an unexpected per-member error is isolated as failed instead of rejecting the whole dispatch', async () => {
  const { ctx, engine } = await setup({ autoTurn: true })
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
  })
  const dev = ctx.agents.get(created.group.members[0].sessionId)
  const originalPresetForSession = ctx.agentPresets.presetForSession
  ctx.agentPresets.presetForSession = (session) => {
    if (session === dev.session) throw new Error('preset lookup exploded')
    return originalPresetForSession.call(ctx.agentPresets, session)
  }

  const output = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: '开发', task: '改代码' }, { member: '测试', task: '跑测试' }] },
    { agent: { id: created.sessionId }, signal: new AbortController().signal },
  )
  assert.match(output, /1\/2 位成员完成/)
  assert.match(output, /派工异常：preset lookup exploded/)
  assert.match(output, /reply from s-created-/, '其他成员照常完成')
})

test('invalid or extreme memberTimeoutMs never disables the timeout', async () => {
  const DAY_MS = 24 * 60 * 60 * 1000
  const DEFAULT_MS = 30 * 60 * 1000
  const cases = [
    [0, DEFAULT_MS],
    [-5, DEFAULT_MS],
    [Number.NaN, DEFAULT_MS],
    [Number.POSITIVE_INFINITY, DEFAULT_MS],
    [1e15, DAY_MS],
  ]
  await withTimerAudit(async ({ delays }) => {
    for (const [input, expected] of cases) {
      delays.length = 0
      const ctx = makeMockCtx({ autoTurn: true })
      const engine = await createEngine(ctx, makeUnit(), { memberTimeoutMs: input })
      registerToolDefinitions(ctx, () => engine)
      const created = await engine.createGroup({
        title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: 'A' }, { displayName: 'B' }],
      })
      const output = await ctx.tools.group_dispatch.execute(
        { assignments: [{ member: 'A', task: 'x' }] },
        { agent: { id: created.sessionId }, signal: new AbortController().signal },
      )
      assert.match(output, /1 位成员已完成本轮派工/)
      assert.ok(
        delays.includes(expected),
        `memberTimeoutMs=${String(input)} 应使用 ${expected}ms，实际排期：${delays.join(',')}`,
      )
      assert.ok(delays.every((ms) => Number.isFinite(ms) && ms > 0 && ms <= DAY_MS), `定时器延迟必须为正有限值：${delays.join(',')}`)
    }
  })
})

// ── 模型继承与缺模型派工 ───────────────────────────────────────────────────

test('new member and moderator sessions record the host default model', async () => {
  const { ctx, engine } = await setup()
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: 'A' }, { displayName: 'B' }],
  })
  const expectedIds = [...created.group.members.map((member) => member.sessionId), created.sessionId]
  assert.equal(ctx.selectedModels.length, 3, '两个新成员与主持人会话各写入一次模型选择')
  for (const sessionId of expectedIds) {
    const call = ctx.selectedModels.find((item) => item.sessionId === sessionId)
    assert.ok(call, `会话 ${sessionId} 应写入模型选择`)
    assert.equal(call.provider, 'magpie')
    assert.equal(call.model, 'group/daily')
  }
})

test('new members added while editing a group also inherit the default model', async () => {
  const { ctx, engine } = await setup()
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: 'A' }, { displayName: 'B' }],
  })
  ctx.selectedModels.length = 0
  await engine.updateGroup({
    groupId: created.group.id,
    existingMembers: created.group.members,
    newMembers: [{ displayName: 'C' }],
  })
  assert.equal(ctx.selectedModels.length, 1, '只给新成员写入')
  assert.equal(ctx.selectedModels[0].model, 'group/daily')
})

test('existing member sessions keep their own model selection', async () => {
  const { ctx, engine } = await setup()
  const a = await ctx.sessionController.create({ workspaceId: 'ws-1' })
  const b = await ctx.sessionController.create({ workspaceId: 'ws-1' })
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1',
    existingMembers: [{ sessionId: a.sessionId }, { sessionId: b.sessionId }],
  })
  assert.deepEqual(
    ctx.selectedModels.map((item) => item.sessionId),
    [created.sessionId],
    '已有成员保持原模型，只为主持人写入默认模型',
  )
})

test('group creation still succeeds when the deployment has no default model', async () => {
  const { ctx, engine } = await setup({ defaultModel: null })
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: 'A' }, { displayName: 'B' }],
  })
  assert.equal(created.group.members.length, 2)
  assert.deepEqual(ctx.selectedModels, [], '没有默认模型时不写入任何模型选择')
})

test('a member pinned to a delisted model is repaired with the default model before dispatch', async () => {
  const { ctx, engine } = await setup({
    autoTurn: true,
    unavailableModels: ['magpie/group/small-auto-failover'],
  })
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
  })
  const dev = ctx.agents.get(created.group.members[0].sessionId)
  dev.model.selection = { provider: 'magpie', model: 'group/small-auto-failover' }
  ctx.selectedModels.length = 0

  const output = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: '开发', task: '改代码' }, { member: '测试', task: '跑测试' }] },
    { agent: { id: created.sessionId }, signal: new AbortController().signal },
  )
  assert.match(output, /2 位成员已完成本轮派工/)
  assert.equal(ctx.selectedModels.length, 1, '只对失效成员写入一次')
  assert.equal(ctx.selectedModels[0].sessionId, dev.id)
  assert.equal(ctx.selectedModels[0].provider, 'magpie')
  assert.equal(ctx.selectedModels[0].model, 'group/daily')
  assert.deepEqual(dev.model.current(), { provider: 'magpie', model: 'group/daily' }, '成员已切到默认模型')
})

test('a member without any model is repaired with the default model before dispatch', async () => {
  const { ctx, engine } = await setup({ autoTurn: true })
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
  })
  const dev = ctx.agents.get(created.group.members[0].sessionId)
  dev.model.selection = null
  ctx.selectedModels.length = 0

  const output = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: '开发', task: '改代码' }, { member: '测试', task: '跑测试' }] },
    { agent: { id: created.sessionId }, signal: new AbortController().signal },
  )
  assert.match(output, /2 位成员已完成本轮派工/)
  assert.equal(ctx.selectedModels.length, 1)
  assert.equal(ctx.selectedModels[0].sessionId, dev.id)
  assert.equal(ctx.selectedModels[0].model, 'group/daily')
})

test('a member whose model is already usable is never rewritten', async () => {
  const { ctx, engine } = await setup({ autoTurn: true })
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
  })
  ctx.selectedModels.length = 0

  const output = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: '开发', task: '改代码' }, { member: '测试', task: '跑测试' }] },
    { agent: { id: created.sessionId }, signal: new AbortController().signal },
  )
  assert.match(output, /2 位成员已完成本轮派工/)
  assert.deepEqual(ctx.selectedModels, [], '可用模型不被覆盖')
})

test('a member is failed when the default model is unavailable too', async () => {
  const { ctx, engine } = await setup({
    autoTurn: true,
    unavailableModels: ['magpie/group/daily', 'magpie/group/small-auto-failover'],
  })
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
  })
  const [dev, tester] = created.group.members.map((member) => ctx.agents.get(member.sessionId))
  dev.model.selection = { provider: 'magpie', model: 'group/small-auto-failover' }
  tester.model.selection = { provider: 'magpie', model: 'group/defective' }
  ctx.selectedModels.length = 0

  const output = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: '开发', task: '改代码' }, { member: '测试', task: '跑测试' }] },
    { agent: { id: created.sessionId }, signal: new AbortController().signal },
  )
  assert.match(output, /1\/2 位成员完成/)
  assert.match(output, /默认模型 magpie\/group\/daily 也不可用：请打开该成员会话手动选择模型后重试/)
  assert.match(output, /reply from s-created-/, '其他成员照常完成')
  assert.deepEqual(ctx.selectedModels, [], '没有可写的默认模型')
})

test('a member is failed when writing the default model is rejected', async () => {
  const { ctx, engine } = await setup({
    autoTurn: true,
    unavailableModels: ['magpie/group/small-auto-failover'],
  })
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
  })
  const dev = ctx.agents.get(created.group.members[0].sessionId)
  dev.model.selection = { provider: 'magpie', model: 'group/small-auto-failover' }
  const originalSelectModel = ctx.sessionController.selectModel
  ctx.sessionController.selectModel = async (request) => {
    if (request.sessionId === dev.id) throw new Error('model write rejected')
    return originalSelectModel.call(ctx.sessionController, request)
  }
  ctx.selectedModels.length = 0

  const output = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: '开发', task: '改代码' }, { member: '测试', task: '跑测试' }] },
    { agent: { id: created.sessionId }, signal: new AbortController().signal },
  )
  assert.match(output, /1\/2 位成员完成/)
  assert.match(output, /无法自动切换到默认模型（magpie\/group\/daily）：model write rejected/)
  assert.match(output, /reply from s-created-/, '其他成员照常完成')
})

// ── 模型预检的有界预算、取消与清理 ─────────────────────────────────────────

test('a hanging model catalog fails that member after a bounded preflight and others finish', { timeout: 5000 }, async (t) => {
  const signals = new Set()
  const addEventListener = AbortSignal.prototype.addEventListener
  t.mock.method(AbortSignal.prototype, 'addEventListener', function (type, ...args) {
    if (type === 'abort') signals.add(this)
    return addEventListener.call(this, type, ...args)
  })
  await withTimerAudit(async ({ rejections, liveTimers }) => {
    const ctx = makeMockCtx({ autoTurn: true })
    const engine = await createEngine(ctx, makeUnit(), { memberTimeoutMs: 60 })
    registerToolDefinitions(ctx, () => engine)
    const created = await engine.createGroup({
      title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
    })
    const dev = ctx.agents.get(created.group.members[0].sessionId)
    dev.model.selection = { provider: 'magpie', model: 'group/small-auto-failover' }
    ctx.modelCatalogHangFor = 'magpie/group/small-auto-failover'

    const startedAt = Date.now()
    const output = await ctx.tools.group_dispatch.execute(
      { assignments: [{ member: '开发', task: '改代码' }, { member: '测试', task: '跑测试' }] },
      { agent: { id: created.sessionId }, signal: new AbortController().signal },
    )
    const elapsed = Date.now() - startedAt

    assert.ok(elapsed < 3000, `目录查询挂起时应在预检预算内返回（实际 ${elapsed}ms）`)
    assert.match(output, /1\/2 位成员完成/)
    assert.match(output, /模型预检超时（60ms）/)
    assert.match(output, /reply from s-created-/, '其他成员照常完成')
    await tick(20)
    assert.equal(liveTimers.size, 0, '预检 timer 与 waiter timer 均已清理')
    for (const signal of signals) assert.deepEqual(getEventListeners(signal, 'abort'), [], 'abort 监听已移除')
    assert.deepEqual(rejections, [], '没有未处理的 Promise 拒绝')
  })
})

test('a hanging selectModel fails the repair after the preflight budget and others finish', { timeout: 5000 }, async () => {
  await withTimerAudit(async ({ rejections, liveTimers }) => {
    const ctx = makeMockCtx({ autoTurn: true, unavailableModels: ['magpie/group/small-auto-failover'] })
    const engine = await createEngine(ctx, makeUnit(), { memberTimeoutMs: 60 })
    registerToolDefinitions(ctx, () => engine)
    const created = await engine.createGroup({
      title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
    })
    const dev = ctx.agents.get(created.group.members[0].sessionId)
    dev.model.selection = { provider: 'magpie', model: 'group/small-auto-failover' }
    ctx.selectedModels.length = 0
    ctx.selectModelHangFor = dev.id

    const startedAt = Date.now()
    const output = await ctx.tools.group_dispatch.execute(
      { assignments: [{ member: '开发', task: '改代码' }, { member: '测试', task: '跑测试' }] },
      { agent: { id: created.sessionId }, signal: new AbortController().signal },
    )
    const elapsed = Date.now() - startedAt

    assert.ok(elapsed < 3000, `写入挂起时应在预检预算内返回（实际 ${elapsed}ms）`)
    assert.match(output, /1\/2 位成员完成/)
    assert.match(output, /模型预检超时（60ms）/)
    assert.match(output, /reply from s-created-/, '其他成员照常完成')
    await tick(20)
    assert.equal(liveTimers.size, 0)
    assert.deepEqual(rejections, [])
  })
})

test('aborting during a hanging preflight ends that member quickly', { timeout: 5000 }, async () => {
  await withTimerAudit(async ({ rejections, liveTimers }) => {
    const ctx = makeMockCtx({ autoTurn: true })
    const engine = await createEngine(ctx, makeUnit(), { memberTimeoutMs: 10000 })
    registerToolDefinitions(ctx, () => engine)
    const created = await engine.createGroup({
      title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
    })
    const dev = ctx.agents.get(created.group.members[0].sessionId)
    dev.model.selection = { provider: 'magpie', model: 'group/small-auto-failover' }
    ctx.modelCatalogHangFor = 'magpie/group/small-auto-failover'

    const abort = new AbortController()
    const startedAt = Date.now()
    const pending = ctx.tools.group_dispatch.execute(
      { assignments: [{ member: '开发', task: '改代码' }, { member: '测试', task: '跑测试' }] },
      { agent: { id: created.sessionId }, signal: abort.signal },
    )
    setTimeout(() => abort.abort(), 10)
    const output = await pending
    const elapsed = Date.now() - startedAt

    assert.ok(elapsed < 1000, `取消应立即结束预检（实际 ${elapsed}ms）`)
    assert.match(output, /模型预检已取消/)
    assert.match(output, /reply from s-created-/, '已完成的成员保留结果')
    await tick(20)
    assert.equal(liveTimers.size, 0)
    assert.deepEqual(rejections, [])
  })
})

test('group creation is not blocked by a hanging model catalog during inherit', { timeout: 5000 }, async () => {
  const ctx = makeMockCtx({})
  const engine = await createEngine(ctx, makeUnit(), { memberTimeoutMs: 80 })
  ctx.modelCatalogHang = true

  const startedAt = Date.now()
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: 'A' }, { displayName: 'B' }],
  })
  const elapsed = Date.now() - startedAt

  assert.ok(elapsed < 3000, `建群不应被目录查询挂住（实际 ${elapsed}ms）`)
  assert.equal(created.group.members.length, 2)
  assert.deepEqual(ctx.selectedModels, [], '预检超时则不写模型，建群继续')
})

test('a model catalog query error fails that member instead of reading as available', async () => {
  const { ctx, engine } = await setup({ autoTurn: true })
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
  })
  const dev = ctx.agents.get(created.group.members[0].sessionId)
  dev.model.selection = { provider: 'magpie', model: 'group/small-auto-failover' }
  ctx.modelCatalogError = new Error('catalog down')
  ctx.modelCatalogErrorFor = 'magpie/group/small-auto-failover'

  const output = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: '开发', task: '改代码' }, { member: '测试', task: '跑测试' }] },
    { agent: { id: created.sessionId }, signal: new AbortController().signal },
  )
  assert.match(output, /1\/2 位成员完成/)
  assert.match(output, /模型预检失败：catalog down/)
  assert.match(output, /reply from s-created-/, '其他成员照常完成')
})

// ── 动态派工 schema 与按需派子集 ───────────────────────────────────────────

const schemaFor = (ctx, sessionId) => {
  const result = ctx.systemPrompt.toolsProvider({ session: { id: sessionId } })
  return Array.isArray(result?.schemas) ? result.schemas[0] : undefined
}

const memberFieldDescription = (schema) => {
  const arrayBranch = schema.parameters.assignments.oneOf.find((branch) => branch.type === 'array')
  return arrayBranch.items.properties.member.description
}

test('the dispatch schema lists the current group members and follows member edits', async () => {
  const { ctx, engine } = await setup()
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1',
    newMembers: [{ displayName: '开发', agentPreset: 'minimal' }, { displayName: '测试' }],
  })

  const first = schemaFor(ctx, created.sessionId)
  assert.ok(first, '群会话返回 dispatch schema')
  assert.equal(first.name, 'group_dispatch')
  assert.match(first.description, /本群可选成员/)
  assert.match(first.description, /开发（预设 minimal）/)
  assert.match(first.description, /测试（沿用会话预设）/)
  assert.match(first.description, /只选择完成当前任务所必需的成员/)
  assert.match(first.parameters.assignments.description, /本群可选成员：开发、测试/)
  assert.match(memberFieldDescription(first), /可选：开发、测试/)
  assert.match(first.description, /跳过并提醒/, '工具说明准确描述名单外成员的跳过行为')
  assert.match(memberFieldDescription(first), /跳过并提醒/)
  assert.match(first.parameters.assignments.description, /JSON 数组本身/, '保留数组/字符串兼容说明')
  assert.ok(first.parameters.assignments.examples, '保留 examples')

  await engine.updateGroup({
    groupId: created.group.id,
    existingMembers: created.group.members.map((member, index) => ({
      sessionId: member.sessionId,
      displayName: index === 0 ? '前端' : '后端',
    })),
  })
  const second = schemaFor(ctx, created.sessionId)
  assert.match(second.description, /前端/)
  assert.match(second.description, /后端/)
  assert.doesNotMatch(second.description, /- 开发/)
  assert.match(memberFieldDescription(second), /可选：前端、后端/)

  assert.deepEqual(schemaFor(ctx, 'some-other-session'), undefined, '非群会话不提供 dispatch schema')
  assert.deepEqual(ctx.systemPrompt.toolsProvider({ session: { id: 'some-other-session' } }), { schemas: [] })
})

test('free-mode prompt asks for dependency batching and accurate skip wording', async () => {
  const { ctx, engine } = await setup()
  const created = await engine.createGroup({
    title: '自由群', workspaceId: 'ws-1', mode: 'free',
    newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
  })
  const text = ctx.systemPrompt.sectionDefinition.text({ session: { id: created.sessionId } })
  assert.match(text, /有前后依赖时分批邀请，不要一次性全拉/)
  assert.match(text, /名单外的成员无法派工（会被跳过并提醒）/)
})

test('the dispatch schema stays usable when the group has no members', async () => {
  const { ctx, engine } = await setup()
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: 'A' }, { displayName: 'B' }],
  })
  const group = engine.groupBySessionId(created.sessionId)
  const original = group.members
  group.members = []
  try {
    const schema = schemaFor(ctx, created.sessionId)
    assert.ok(schema)
    assert.match(schema.description, /当前群还没有成员/)
    assert.match(memberFieldDescription(schema), /暂无成员/)
  } finally {
    group.members = original
  }
})

test('dispatching one member leaves other member sessions untouched', async () => {
  const { ctx, engine } = await setup({ autoTurn: true })
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
  })
  const [dev, tester] = created.group.members.map((member) => ctx.agents.get(member.sessionId))

  const output = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: '开发', task: '只改代码' }] },
    { agent: { id: created.sessionId }, signal: new AbortController().signal },
  )
  assert.equal(dev.prompts.length, 1, '被选中的成员收到任务')
  assert.equal(tester.prompts.length, 0, '未选中的成员不会被拉起')
  assert.match(output, /1 位成员已完成本轮派工/)
  assert.match(output, /### 开发/)
  assert.doesNotMatch(output, /### 测试/)
})

test('dispatching two selected members runs exactly those two', async () => {
  const { ctx, engine } = await setup({ autoTurn: true })
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
  })
  const [dev, tester] = created.group.members.map((member) => ctx.agents.get(member.sessionId))

  const output = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: '开发', task: '改代码' }, { member: '测试', task: '跑测试' }] },
    { agent: { id: created.sessionId }, signal: new AbortController().signal },
  )
  assert.equal(dev.prompts.length, 1)
  assert.equal(tester.prompts.length, 1)
  assert.match(output, /2 位成员已完成本轮派工/)
  assert.match(output, /### 开发/)
  assert.match(output, /### 测试/)
})

test('an unknown member is skipped and the available roster is listed', async () => {
  const { ctx, engine } = await setup({ autoTurn: true })
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
  })
  const members = created.group.members.map((member) => ctx.agents.get(member.sessionId))

  const output = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: '运维', task: '部署' }] },
    { agent: { id: created.sessionId }, signal: new AbortController().signal },
  )
  assert.match(output, /没有匹配的成员（运维）/, '指明被跳过的成员名')
  assert.match(output, /开发、测试/, '列出本群可用成员')
  assert.ok(members.every((member) => member.prompts.length === 0), '名单外成员不会被拉起')
})

test('a mixed dispatch skips unknown names, tells the moderator, and still runs valid members', async () => {
  const { ctx, engine } = await setup({ autoTurn: true })
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
  })
  const [dev, tester] = created.group.members.map((member) => ctx.agents.get(member.sessionId))

  const output = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: '开发', task: '改代码' }, { member: '运维', task: '部署' }] },
    { agent: { id: created.sessionId }, signal: new AbortController().signal },
  )
  assert.equal(dev.prompts.length, 1, '有效成员照常派工')
  assert.equal(tester.prompts.length, 0, '未在 assignments 中的成员不被拉起')
  assert.match(output, /1 位成员已完成本轮派工/)
  assert.match(output, /注意：以下成员不在本群名单内，已跳过：运维/, '被跳过的名单回报给主持人')
  assert.match(output, /### 开发/)
  assert.doesNotMatch(output, /### 运维/)
})

// ── 跳过名单的脱敏、归一化与限长 ───────────────────────────────────────────

test('describeSkippedMembers hides opaque ids and normalizes duplicate labels', () => {
  assert.deepEqual(describeSkippedMembers(['session-unknown-1111']), ['名单外成员'], '单个会话 id 不回显')
  assert.deepEqual(describeSkippedMembers(['运维', '@运维']), ['运维'], '去 @ 后去重')
  assert.deepEqual(describeSkippedMembers(['session-a', 'session-b']), ['名单外引用（2 个）'], '多个 id 汇总')
  assert.deepEqual(
    describeSkippedMembers(['运维', 'session-a', 'session-b']),
    ['运维', '名单外引用（2 个）'],
    '可读名称与 id 混排',
  )
  const long = describeSkippedMembers([`@${'开'.repeat(100)}\u0007\n`])
  assert.equal(long.length, 1)
  assert.equal(Array.from(long[0]).length, 40, '标签限长 40 字符')
  assert.ok(long[0].endsWith('…'))
  assert.doesNotMatch(long[0], /[\u0000-\u001f\u007f-\u009f]/, '控制字符被剔除')
  assert.deepEqual(describeSkippedMembers(['x'.repeat(100)]), ['名单外成员'], '超长 ASCII 令牌按不透明引用处理')
  assert.deepEqual(describeSkippedMembers(['\u0001\u0002']), ['名单外成员'], '纯控制字符使用通用标签')
})

test('an unknown session id is not echoed in the skipped note', async () => {
  const { ctx, engine } = await setup({ autoTurn: true })
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
  })
  const dev = ctx.agents.get(created.group.members[0].sessionId)

  const output = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: '开发', task: '改代码' }, { member: 'session-unknown-1111', task: '部署' }] },
    { agent: { id: created.sessionId }, signal: new AbortController().signal },
  )
  assert.equal(dev.prompts.length, 1)
  assert.doesNotMatch(output, /session-unknown-1111/, '会话 id 不得出现在汇总里')
  assert.match(output, /已跳过：名单外成员/)
  assert.match(output, /1 位成员已完成本轮派工/)
})

test('all-invalid session ids use a generic aggregate label', async () => {
  const { ctx, engine } = await setup({ autoTurn: true })
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
  })

  const output = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: 'session-aaa', task: 'x' }, { member: 'session-bbb', task: 'y' }] },
    { agent: { id: created.sessionId }, signal: new AbortController().signal },
  )
  assert.doesNotMatch(output, /session-aaa|session-bbb/)
  assert.match(output, /没有匹配的成员（名单外引用（2 个））/)  
  assert.match(output, /开发、测试/)
})

test('"运维" and "@运维" appear only once in the skipped note', async () => {
  const { ctx, engine } = await setup({ autoTurn: true })
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
  })

  const output = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: '运维', task: 'a' }, { member: '@运维', task: 'b' }] },
    { agent: { id: created.sessionId }, signal: new AbortController().signal },
  )
  assert.match(output, /没有匹配的成员（运维）/)  
  assert.equal((output.match(/运维/g) ?? []).length, 1, '归一化后只显示一次')
  assert.doesNotMatch(output, /@运维/)
})

test('overlong or control-character member input cannot break the summary', async () => {
  const { ctx, engine } = await setup({ autoTurn: true })
  const created = await engine.createGroup({
    title: '群', workspaceId: 'ws-1', newMembers: [{ displayName: '开发' }, { displayName: '测试' }],
  })
  const dev = ctx.agents.get(created.group.members[0].sessionId)
  const weird = `@${'开'.repeat(120)}\u0000\u001b\n`

  const output = await ctx.tools.group_dispatch.execute(
    { assignments: [{ member: '开发', task: '改代码' }, { member: weird, task: '异常输入' }] },
    { agent: { id: created.sessionId }, signal: new AbortController().signal },
  )
  assert.equal(dev.prompts.length, 1, '有效成员照常执行')
  assert.match(output, /1 位成员已完成本轮派工/)
  assert.ok(!output.includes('开'.repeat(60)), '超长输入被截断')
  assert.doesNotMatch(output, /[\u0000\u0007\u001b]/, '控制字符不进入汇总')
  assert.match(output, /已跳过：开+…/)
})
