/**
 * Responsive layout tests for client.js modals (wide vs compact <576px),
 * including viewport resize listener registration/cleanup and the no-window-listener fallback.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const WIDE_MEMBER_GRID = '24px minmax(80px, 0.9fr) minmax(110px, 1.1fr) minmax(110px, 1.1fr) 32px'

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
    return {
      get tree() { return tree },
      refresh() { run(); return tree },
      unmount() {
        for (const state of states) {
          state?.cleanup?.()
          if (state) state.cleanup = null
        }
        effects.length = 0
      },
    }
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
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

async function mountClient({ width = 1280, withWindowListeners = true } = {}) {
  let record = null
  const resizeListeners = new Set()
  const windowObj = {
    innerWidth: width,
    __ModuleLoader__: { load(mod) { record = mod } },
    confirm: () => true,
  }
  if (withWindowListeners) {
    windowObj.addEventListener = (type, fn) => { if (type === 'resize') resizeListeners.add(fn) }
    windowObj.removeEventListener = (type, fn) => { if (type === 'resize') resizeListeners.delete(fn) }
  }
  const sandbox = {
    window: windowObj,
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
  const group = {
    id: 'g1', title: '响应式群', mode: 'dispatch', agentPreset: null,
    members: [{ sessionId: 's1', displayName: '开发', agentPreset: null }],
  }
  const remote = {
    getGroup: async () => ({ ok: true, value: { group, active: true } }),
    groupForSession: async () => ({ ok: true, value: { group, active: true } }),
    deleteGroup: async () => ({ ok: true, value: { deleted: true } }),
    stopRun: async () => ({ ok: true, value: { stopped: true } }),
    catalog: async () => ({
      ok: true,
      value: {
        workspaces: [{ id: 'ws-1', title: '工作区一' }],
        sessions: [{ id: 's1', title: '这是一个名字特别特别长的会话标题用于验证省略与换行不会横向撑破弹窗' }],
        presets: [{ id: 'standard', name: '标准' }],
        workspaceBySession: { s1: 'ws-1' },
        groups: [],
      },
    }),
    updateGroup: async () => ({ ok: true, value: { group } }),
    createGroup: async () => ({ ok: true, value: { group, sessionId: 's' } }),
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
    uiWorkspace: { startSession() {}, openSession() {} },
  }
  await mod.apply(ctx)
  return {
    ctx,
    render,
    windowObj,
    resizeListeners,
    dispatchResize(w) {
      windowObj.innerWidth = w
      for (const fn of [...resizeListeners]) fn()
    },
    overlay: slots.get('shell.overlay'),
    header: slots.get('conversation.session.header.actions'),
  }
}

/** Open create dialog and select session s1 so both existing and draft rows render. */
async function openCreateWithRows(env) {
  // Trigger choice via intercepted startSession.
  env.ctx.uiWorkspace.startSession('ws-1')
  const r = env.render(env.overlay({}))
  buttonsWithText(r.tree, '群聊')[0].props.onClick()
  await flush()
  r.refresh()
  const checkbox = findAll(r.tree, (n) => n.type === 'input' && n.props?.type === 'checkbox')[0]
  checkbox.props.onChange({ target: { checked: true } })
  buttonsWithText(r.refresh(), '新建成员会话')[0].props.onClick()
  return r.refresh()
}

test('wide (1280px): five-column member grid, visible header, 2-column choices and header/body/footer structure', async () => {
  const env = await mountClient({ width: 1280 })
  const tree = await openCreateWithRows(env)

  const rows = findAll(tree, (n) => n.props?.['data-member-row'])
  assert.ok(rows.length >= 2, '既有成员行与草稿行均渲染')
  for (const row of rows) assert.equal(row.props.style.gridTemplateColumns, WIDE_MEMBER_GRID, '宽屏保持原五列')

  const head = findAll(tree, (n) => n.props?.style?.gridTemplateColumns === WIDE_MEMBER_GRID && !n.props?.['data-member-row'])[0]
  assert.ok(head && head.props.style.display !== 'none', '宽屏显示表头')

  const dialog = findAll(tree, (n) => n.props?.style?.borderRadius === '16px')[0]
  assert.ok(dialog, '找到创建弹窗')
  assert.match(String(dialog.props.style.maxHeight), /vh/, 'maxHeight 使用视口高度约束')
  assert.equal(dialog.props.style.overflowX, 'hidden')
  assert.equal(dialog.props.style.display, 'flex')
  assert.equal(dialog.props.style.flexDirection, 'column')

  const scrollBody = findAll(dialog, (n) => n.props?.style?.overflowY === 'auto')[0]
  assert.ok(scrollBody && scrollBody.props.style.minHeight === 0 && String(scrollBody.props.style.flex).includes('1'), '内容区 flex:1 + minHeight:0 单独滚动')
  const footerActions = findAll(dialog, (n) => n.props?.style?.flexWrap === 'wrap' && n.props?.style?.justifyContent === 'flex-end')
  assert.ok(footerActions.length > 0, '底部操作按钮支持换行')

  // Back to choice dialog to check wide choices.
  buttonsWithText(tree, '取消').at(-1).props.onClick()
  env.ctx.uiWorkspace.startSession('ws-1')
  const choiceTree = env.render(env.overlay({})).tree
  const choicesGrid = findAll(choiceTree, (n) => n.props?.style?.gridTemplateColumns === 'repeat(2, minmax(0,1fr))')[0]
  assert.ok(choicesGrid, '宽屏二选一保持 2 列')
})

test('compact (375px and 320px): stacked member cards with labels, hidden table header, constrained dialog and 1-column choices', async () => {
  for (const width of [375, 320]) {
    const env = await mountClient({ width })
    const tree = await openCreateWithRows(env)

    const backdrop = tree
    assert.equal(backdrop.props.style.padding, '12px', `${width}px 窄屏 backdrop 留边 12px`)

    const rows = findAll(tree, (n) => n.props?.['data-member-row'])
    assert.ok(rows.length >= 2)
    for (const row of rows) {
      assert.equal(row.props.style.gridTemplateColumns, 'minmax(0, 1fr)', `${width}px 成员行单列堆叠`)
      const text = textOf(row)
      assert.ok(text.includes('群内显示名') && text.includes('Agent 预设') && text.includes('来源'), '每栏有可读标签')
      for (const field of findAll(row, (n) => n.type === 'input' && n.props?.type !== 'checkbox').concat(findAll(row, (n) => n.type === 'select'))) {
        assert.equal(field.props.style.width, '100%')
        assert.equal(field.props.style.minWidth, 0)
        assert.equal(field.props.style.boxSizing, 'border-box')
      }
    }

    const heads = findAll(tree, (n) => n.props?.style?.gridTemplateColumns === WIDE_MEMBER_GRID)
    assert.ok(heads.every((h) => h.props.style.display === 'none'), '窄屏隐藏原五列表头避免列错位')

    const dialog = findAll(tree, (n) => n.props?.style?.borderRadius === '16px')[0]
    assert.equal(dialog.props.style.maxWidth, '100%')
    assert.equal(dialog.props.style.overflowX, 'hidden')
    assert.ok(dialog.props.style.maxHeight)
    assert.ok(findAll(dialog, (n) => n.props?.style?.overflowY === 'auto').length > 0, '窄屏同样只在内容区滚动')
  }

  // Choice dialog compact layout.
  const env = await mountClient({ width: 375 })
  env.ctx.uiWorkspace.startSession('ws-1')
  const choiceTree = env.render(env.overlay({})).tree
  assert.ok(findAll(choiceTree, (n) => n.props?.style?.gridTemplateColumns === 'minmax(0, 1fr)').length > 0, '窄屏 choices 改 1 列')
  const cards = findAll(choiceTree, (n) => n.type === 'button' && n.props?.style?.textAlign === 'left')
  assert.ok(cards.every((c) => c.props.style.padding === '12px'), 'choiceCard padding 缩小')
})

test('edit dialog outer wrapper stays a bounded flex column with the stop button attached and behavior intact', async () => {
  const env = await mountClient({ width: 375 })
  const headerRender = env.render(env.header({ sessionId: 's-group' }))
  await flush()
  buttonsWithText(headerRender.refresh(), '群聊设置')[0].props.onClick()
  const overlayRender = env.render(env.overlay({}))
  await flush()
  const tree = overlayRender.refresh()

  const column = findAll(tree, (n) => n.props?.style?.width === 'min(620px, 100%)' && n.props?.style?.maxHeight === '100%' && n.props?.style?.flexDirection === 'column')[0]
  assert.ok(column, '外层包成受限高度的 flex column 容器')
  const stopButtons = buttonsWithText(column, '停止本轮')
  assert.equal(stopButtons.length, 1, '停止本轮按钮仍在弹窗外层容器中')
  assert.ok(buttonsWithText(column, '保存').length > 0 && buttonsWithText(column, '取消').length > 0, '保存/取消按钮保持不变')
})

test('resize updates layout across the 576px breakpoint and removes listeners on unmount', async () => {
  const env = await mountClient({ width: 1280 })
  const r = env.render(env.overlay({}))
  env.ctx.uiWorkspace.startSession('ws-1')
  assert.ok(findAll(r.refresh(), (n) => n.props?.style?.gridTemplateColumns === 'repeat(2, minmax(0,1fr))').length > 0)
  assert.ok(env.resizeListeners.size > 0, '挂载后注册了 resize 监听')

  env.dispatchResize(360)
  assert.ok(findAll(r.refresh(), (n) => n.props?.style?.gridTemplateColumns === 'minmax(0, 1fr)').length > 0, 'resize 到 360px 后切换为单列布局')

  env.dispatchResize(1280)
  assert.ok(findAll(r.refresh(), (n) => n.props?.style?.gridTemplateColumns === 'repeat(2, minmax(0,1fr))').length > 0, 'resize 回 1280px 后恢复宽屏布局')

  r.unmount()
  assert.equal(env.resizeListeners.size, 0, '组件卸载后 resize 监听器全部移除')
})

test('sandbox without window resize listeners (SSR-like) renders wide layout without throwing', async () => {
  const env = await mountClient({ width: undefined, withWindowListeners: false })
  env.ctx.uiWorkspace.startSession('ws-1')
  const tree = env.render(env.overlay({})).tree
  assert.ok(findAll(tree, (n) => n.props?.style?.gridTemplateColumns === 'repeat(2, minmax(0,1fr))').length > 0)
})
