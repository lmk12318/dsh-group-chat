/**
 * Tests for the Client half (client.js): remote parameter contract and edit
 * dialog hydration.
 *
 * client.js registers its components through `window.__ModuleLoader__`. We load
 * it inside a `node:vm` context with a small hook-based React stand-in and mount
 * its real slot components (`shell.overlay` and header actions), driving the
 * store the module created itself.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/** Minimal hooks implementation with manual full-tree re-render. */
function createReact() {
  let states = []
  let index = 0
  const effects = []

  const React = {
    createElement(type, props, ...children) {
      const rest = { ...(props ?? {}) }
      delete rest.children
      const flat = children.flat().filter((child) => child !== null && child !== undefined && child !== false)
      return { type, props: { ...rest, children: flat } }
    },
    useState(initial) {
      const slot = index++
      if (states.length <= slot) states[slot] = { value: typeof initial === 'function' ? initial() : initial }
      const state = states[slot]
      return [state.value, (next) => { state.value = typeof next === 'function' ? next(state.value) : next }]
    },
    useRef(initial) {
      const slot = index++
      if (states.length <= slot) states[slot] = { current: initial }
      return states[slot]
    },
    useEffect(fn, deps) {
      const slot = index++
      if (states.length <= slot) states[slot] = { cleanup: null, deps: undefined }
      const state = states[slot]
      const changed = !state.deps || !deps || deps.length !== state.deps.length || deps.some((d, i) => !Object.is(d, state.deps[i]))
      if (!changed) return
      state.deps = deps ? [...deps] : undefined
      effects.push(() => {
        state.cleanup?.()
        const cleanup = fn()
        state.cleanup = typeof cleanup === 'function' ? cleanup : null
      })
    },
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot() },
  }

  function expand(node) {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map(expand).filter((item) => item !== null)
    if (typeof node.type === 'function') return expand(node.type(node.props ?? {}))
    const props = { ...(node.props ?? {}) }
    props.children = (props.children ?? []).map(expand).filter((child) => child !== null)
    return { type: node.type, props }
  }

  function render(rootElement) {
    let tree = null
    const run = () => {
      for (let pass = 0; pass < 10; pass++) {
        index = 0
        tree = expand(rootElement)
        const toRun = effects.splice(0)
        for (const runEffect of toRun) runEffect()
        if (toRun.length === 0) break
      }
    }
    run()
    return { get tree() { return tree }, refresh() { run(); return tree } }
  }
  return { React, render }
}

function findAll(node, predicate, found = []) {
  if (node === null || node === undefined || typeof node === 'string') return found
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, found)
    return found
  }
  if (predicate(node)) found.push(node)
  for (const child of node.props?.children ?? []) findAll(child, predicate, found)
  return found
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.props?.children ?? []).map(textOf).join('')
}

const buttonsWithText = (tree, text) => findAll(tree, (node) => node.type === 'button' && textOf(node).includes(text))
const hasText = (tree, text) => textOf(tree).includes(text)
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

/** Load and mount client.js with an instrumented environment. */
async function mountClient(overrides = {}) {
  let record = null
  const sandbox = {
    window: { __ModuleLoader__: { load(mod) { record = mod } }, confirm: () => true },
    console: { error() {}, log() {}, warn() {} },
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout,
    clearTimeout,
  }
  runInNewContext(readFileSync(join(root, 'client.js'), 'utf8'), sandbox)

  const { React, render } = createReact()
  const mod = record.factory((name) => (name === 'react' ? React : (() => { throw new Error(name) })()))

  const slots = new Map()
  const calls = { deleteGroup: [], stopRun: [], getGroup: [], createGroup: [], startSession: [], openSession: [] }
  const group = overrides.group ?? { id: 'g1', title: '群', mode: 'dispatch', agentPreset: null, members: [] }
  const remote = {
    getGroup: async ({ groupId }) => {
      calls.getGroup.push(groupId)
      if (overrides.getGroup) return overrides.getGroup(groupId)
      return { ok: true, value: { group, active: overrides.active ?? false } }
    },
    deleteGroup: async (req) => { calls.deleteGroup.push(req); return { ok: true, value: overrides.deleteResult ?? { deleted: true } } },
    stopRun: async (req) => {
      calls.stopRun.push(req)
      if (overrides.stopRejects) return { ok: false, error: { message: 'stop failed' } }
      return { ok: true, value: overrides.stopResult ?? { stopped: true } }
    },
    groupForSession: async () => ({ ok: true, value: { group: { id: group.id, title: group.title, mode: group.mode, members: group.members }, active: overrides.active ?? false } }),
    catalog: async () => ({ ok: true, value: { workspaces: [], sessions: [], presets: [], groups: [] } }),
    updateGroup: async () => ({ ok: true, value: { group } }),
    createGroup: async (req) => { calls.createGroup.push(req); return { ok: true, value: { group, sessionId: 's' } } },
  }

  const ctx = {
    effect(fn) { fn(); return () => {} },
    remote: { $mount: async () => () => {}, groupChat: remote },
    inject: (_names, cb) => { cb(ctx); return Promise.resolve() },
    slots: {
      inject: (_name, cb) => cb(),
      register: (opts, component) => { slots.set(opts.name, component); return () => {} },
    },
    locale: { register: () => () => {}, getLocale: () => ({ id: 'zh' }) },
    uiWorkspace: {
      startSession(...args) { calls.startSession.push(args); return undefined },
      openSession(id) { calls.openSession.push(id) },
    },
  }
  await mod.apply(ctx)
  return {
    render, calls, ctx,
    overlay: slots.get('shell.overlay'),
    header: slots.get('conversation.session.header.actions'),
  }
}

/** Open the edit dialog through the header action and return the overlay render handle. */
async function openEditDialog(env) {
  const headerRender = env.render(env.header({ sessionId: 's-group' }))
  await flush()
  const editBtn = buttonsWithText(headerRender.refresh(), '群聊设置')[0]
  assert.ok(editBtn, '标题栏显示「群聊设置」按钮')
  editBtn.props.onClick()
  return env.render(env.overlay({}))
}

test('choice dialog offers both options and "创建会话" calls the original startSession', async () => {
  const env = await mountClient()
  // The module replaced uiWorkspace.startSession; calling it opens the choice dialog.
  env.ctx.uiWorkspace.startSession('ws-1')
  const r = env.render(env.overlay({}))
  assert.ok(buttonsWithText(r.tree, '创建会话').length > 0, '显示「创建会话」选项')
  assert.ok(buttonsWithText(r.tree, '群聊').length > 0, '显示「群聊」选项')

  buttonsWithText(r.tree, '创建会话')[0].props.onClick()
  r.refresh()
  assert.deepEqual(Array.from(env.calls.startSession.at(-1)), ['ws-1'], '原 startSession 以原参数调用')
})

test('edit dialog shows loading before getGroup resolves, then renders group fields', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const group = { id: 'g1', title: '既有群聊', mode: 'free', agentPreset: 'minimal', members: [] }
  const env = await mountClient({ group, getGroup: () => gate.then(() => ({ ok: true, value: { group, active: false } })) })

  const overlayRender = await openEditDialog(env)
  assert.ok(hasText(overlayRender.tree, '加载中'), 'getGroup 未返回前显示加载态')
  assert.equal(buttonsWithText(overlayRender.tree, '保存').length, 0, '加载阶段不可提交保存')

  release()
  await flush()
  const tree = overlayRender.refresh()
  const titleInput = findAll(tree, (n) => n.type === 'input' && n.props?.placeholder === '例如：项目协作群')[0]
  assert.ok(titleInput, '渲染出群名输入框')
  assert.equal(titleInput.props.value, '既有群聊', '群名输入框回填群名')
})

test('edit dialog renders an error and no form when getGroup fails', async () => {
  const env = await mountClient({ getGroup: async () => ({ ok: false, error: { message: 'network down' } }) })
  const overlayRender = await openEditDialog(env)
  await flush()
  const tree = overlayRender.refresh()
  assert.ok(hasText(tree, 'network down'), `显示错误信息：${textOf(tree).slice(0, 120)}`)
  assert.equal(buttonsWithText(tree, '保存').length, 0, '出错时不提供可提交的保存按钮')
})

test('delete button passes { groupId } and keeps the dialog open on deleted:false', async () => {
  const env = await mountClient({ deleteResult: { deleted: false } })
  const overlayRender = await openEditDialog(env)
  await flush()
  const del = buttonsWithText(overlayRender.refresh(), '删除群聊')
  assert.ok(del.length > 0, '编辑弹窗显示删除按钮')
  del[0].props.onClick()
  await flush()
  assert.equal(env.calls.deleteGroup.length, 1, '调用了 deleteGroup')
  assert.equal(env.calls.deleteGroup[0].groupId, 'g1', '以 { groupId } 作为参数')
  assert.equal(Object.keys(env.calls.deleteGroup[0]).length, 1)
  const after = overlayRender.refresh()
  assert.ok(buttonsWithText(after, '删除群聊').length > 0, 'deleted:false 时弹窗不关闭')
  assert.ok(hasText(after, '删除失败'), '显示删除失败提示')
})

test('stop buttons pass { groupId } and never swallow failures into a false "idle" state', async () => {
  const env = await mountClient({ stopRejects: true, active: true })
  const headerRender = env.render(env.header({ sessionId: 's-group' }))
  await flush()
  const stopBtn = buttonsWithText(headerRender.refresh(), '停止本轮')[0]
  assert.ok(stopBtn, '运行中显示「停止本轮」按钮')
  stopBtn.props.onClick()
  await flush()
  assert.equal(env.calls.stopRun[0].groupId, 'g1', '以 { groupId } 作为参数')
  assert.equal(Object.keys(env.calls.stopRun[0]).length, 1)
  // The failed stop must not flip local active to false.
  const after = headerRender.refresh()
  assert.ok(buttonsWithText(after, '停止本轮').length > 0, '停止失败后仍显示运行中状态')

  // Settings dialog stop button: failure shows an error and does not close.
  const overlayRender = await openEditDialog(env)
  await flush()
  const stopInDialog = buttonsWithText(overlayRender.refresh(), '停止本轮')[0]
  stopInDialog.props.onClick()
  await flush()
  assert.equal(env.calls.stopRun.at(-1).groupId, 'g1')
  assert.ok(buttonsWithText(overlayRender.refresh(), '群聊设置').length === 0, '弹窗仍在（未关闭）')
})

test('auto-filling two members from an empty form gives distinct names', async () => {
  const env = await mountClient()
  env.ctx.uiWorkspace.startSession('ws-1')
  const r = env.render(env.overlay({}))
  buttonsWithText(r.tree, '群聊')[0].props.onClick()
  await flush()
  let tree = r.refresh()
  // Remove the two prefilled drafts so the form has 0 members and 0 drafts.
  for (let i = 0; i < 2; i++) {
    const remove = findAll(tree, (n) => n.type === 'button' && n.props?.title === '移除')
    assert.equal(remove.length, 2 - i, '空工作区预填两个草稿')
    remove[0].props.onClick()
    tree = r.refresh()
  }
  buttonsWithText(tree, '创建')[0].props.onClick()
  await flush()
  assert.equal(env.calls.createGroup.length, 1, '提交时自动补齐到 2 个成员')
  const names = Array.from(env.calls.createGroup[0].newMembers, (m) => m.displayName)
  assert.deepEqual(names, ['开发', '测试'], `自动补齐名称不得重复：${names.join('、')}`)
})
