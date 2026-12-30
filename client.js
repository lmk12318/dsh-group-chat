/**
 * Web half of @lmk/dsh-group-chat.
 *
 * Intercepts the sidebar "New session" button to offer a two-way choice:
 * "创建会话" (native new session) or "群聊" (create a group chat from existing
 * sessions in the same workspace). The created group chat is an ordinary DSH
 * Session, so it shows up in the conversation list and renders in the normal
 * conversation view. A header action on group sessions opens group settings.
 */
window.__ModuleLoader__.load({
  id: '@lmk/dsh-group-chat',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useSyncExternalStore } = React

    const strictCodec = (typeSymbol) => ({ mode: 'strict', typeSymbol, create: () => ({}) })
    const resultCodec = (typeSymbol) => ({ mode: 'src-json', typeSymbol })
    const methods = [
      'catalog', 'getGroup', 'groupForSession', 'createGroup', 'updateGroup', 'deleteGroup', 'sendMessage', 'stopRun',
    ]
    const descriptors = methods.map((method) => ({
      id: `dsh-group-chat#groupChat/${method}`,
      service: 'groupChat',
      namespace: 'groupChat',
      method,
      invocation: { kind: 'direct' },
      parameters: [{ name: 'request', wire: 'request', source: 'json', codec: strictCodec(`dsh-group-chat#${method}:request`) }],
      result: resultCodec(`dsh-group-chat#${method}:result`),
    }))
    const GROUP_CHAT_REMOTE = { package: 'dsh-group-chat', descriptors }

    /** src-json Remote results resolve as the RPC envelope { ok, value } — unwrap it. */
    const unwrap = (promise) => promise.then((res) => {
      if (res && typeof res === 'object' && Object.hasOwn(res, 'ok')) {
        if (res.ok) return res.value
        throw new Error(res.error?.message ?? '操作失败')
      }
      return res
    })

    const NS = 'dsh-group-chat'
    const dict = {
      zh: {
        choiceTitle: '新建',
        choiceDesc: '选择要创建的内容',
        choiceSession: '创建会话',
        choiceSessionDesc: '开启一个普通对话会话',
        choiceGroup: '群聊',
        choiceGroupDesc: '拉入同一工作区的多个已有会话协作',
        cancel: '取消',
        newGroup: '新建群聊',
        editGroup: '群聊设置',
        title: '群聊名称',
        workspace: '工作区',
        mode: '发言模式',
        modeDispatch: '主持人调度',
        modeFree: '自由发言',
        moderator: '主持人（项目经理）',
        members: '群成员',
        agentPreset: 'Agent 预设',
        inheritPreset: '沿用会话预设',
        displayName: '群内显示名',
        moderatorPreset: '主持人（群聊窗口）Agent 预设',
        roleHint: '群聊窗口本身就是主持人（项目经理）会话：在这里直接对话，主持人用 group_dispatch 把任务派给下方角色成员并汇总结果。',
        sourceCol: '来源 / 会话',
        nameCol: '角色 / 群内显示名',
        presetCol: 'Agent 预设',
        newSessionTag: '新会话',
        addNewMember: '新建成员会话',
        noSessionsHint: '该工作区暂无已有会话，可直接新建会话成员（已预填 2 个）',
        autoCreateHint: '成员不足 2 个时，将在创建时自动新建补齐',
        save: '保存',
        create: '创建并打开',
        stop: '停止本轮',
        deleteGroup: '删除群聊',
        confirmDelete: '确定删除这个群聊？原成员会话与消息不会受影响。',
        running: '协作进行中…',
        mentionHint: '点成员名可插入 @提及',
      },
      en: {
        choiceTitle: 'Create new',
        choiceDesc: 'Choose what to create',
        choiceSession: 'New session',
        choiceSessionDesc: 'Start a normal conversation session',
        choiceGroup: 'Group chat',
        choiceGroupDesc: 'Bring existing sessions in one workspace together',
        cancel: 'Cancel',
        newGroup: 'New group chat',
        editGroup: 'Group settings',
        title: 'Group name',
        workspace: 'Workspace',
        mode: 'Speaking mode',
        modeDispatch: 'Coordinator dispatch',
        modeFree: 'Free speech',
        moderator: 'Coordinator (project manager)',
        members: 'Members',
        agentPreset: 'Agent preset',
        inheritPreset: 'Inherit session preset',
        displayName: 'Display name',
        moderatorPreset: 'Moderator (group window) agent preset',
        roleHint: 'The group window itself is the moderator (project manager): talk here; it dispatches tasks to role member sessions below and summarizes results.',
        sourceCol: 'Source',
        nameCol: 'Role / display name',
        presetCol: 'Agent preset',
        newSessionTag: 'New session',
        addNewMember: 'New member session',
        noSessionsHint: 'No existing sessions in this workspace; new member sessions are prefilled',
        autoCreateHint: 'When fewer than 2 members exist, new sessions are created automatically on submit',
        save: 'Save',
        create: 'Create & open',
        stop: 'Stop round',
        deleteGroup: 'Delete group',
        confirmDelete: 'Delete this group? Original member sessions stay intact.',
        running: 'Collaborating…',
        mentionHint: 'Click a member name to insert an @mention',
      },
    }

    const token = (name, fallback) => `var(--dsw-alias-${name}, ${fallback})`

    // Compact breakpoint aligned with Bootstrap `sm` (<576px).
    const COMPACT_BREAKPOINT = 576
    const MEMBER_GRID_WIDE = '24px minmax(80px, 0.9fr) minmax(110px, 1.1fr) minmax(110px, 1.1fr) 32px'

    const readViewportWidth = () => {
      if (typeof window === 'undefined') return 1280
      const width = Number(window.innerWidth)
      return Number.isFinite(width) && width > 0 ? width : 1280
    }

    /** Track viewport width; safe in SSR / non-DOM test sandboxes without window listeners. */
    function useViewportWidth() {
      const [width, setWidth] = useState(readViewportWidth)
      useEffect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const onResize = () => setWidth(readViewportWidth())
        window.addEventListener('resize', onResize)
        onResize()
        return () => { window.removeEventListener('resize', onResize) }
      }, [])
      return width
    }

    const dvhUnit = () => {
      try {
        return typeof CSS !== 'undefined' && CSS?.supports?.('height', '1dvh') ? 'dvh' : 'vh'
      } catch {
        return 'vh'
      }
    }
    const modalMaxHeight = () => `min(86${dvhUnit()}, 760px)` // fallback unit is vh when dvh unsupported

    const styles = {
      backdrop: {
        position: 'fixed', inset: 0, zIndex: 1200,
        pointerEvents: 'auto',
        background: 'rgba(0,0,0,.42)', display: 'flex',
        alignItems: 'center', justifyContent: 'center',
        padding: '20px', boxSizing: 'border-box', overflow: 'hidden',
      },
      dialog: {
        width: 'min(620px, 100%)', maxWidth: '100%', maxHeight: modalMaxHeight(),
        display: 'flex', flexDirection: 'column', minHeight: 0,
        overflowY: 'hidden', overflowX: 'hidden',
        borderRadius: '16px', padding: 0, boxSizing: 'border-box',
        background: token('bg-base', '#fff'), color: token('label-primary', '#1b1b1f'),
        boxShadow: '0 18px 60px rgba(0,0,0,.28)', fontSize: '13px',
      },
      dialogHeader: { flexShrink: 0, padding: '20px 22px 0', boxSizing: 'border-box' },
      dialogBody: {
        flex: '1 1 auto', minHeight: 0, overflowY: 'auto', overflowX: 'hidden',
        padding: '0 22px 4px', boxSizing: 'border-box',
      },
      dialogFooter: { flexShrink: 0, padding: '14px 22px 20px', boxSizing: 'border-box' },
      // Wrapper around edit dialog + optional "停止本轮" box so both share one centered column.
      overlayColumn: {
        display: 'flex', flexDirection: 'column', alignItems: 'center',
        width: 'min(620px, 100%)', maxWidth: '100%', maxHeight: '100%', minHeight: 0,
        boxSizing: 'border-box',
      },
      title: { fontWeight: 600, fontSize: '17px', marginBottom: '4px' },
      hint: { color: token('label-tertiary', '#888'), fontSize: '12px' },
      hintBox: {
        fontSize: '12px', lineHeight: '1.6', color: token('label-secondary', '#555'),
        background: token('bg-layer-1', '#f5f7fb'), borderRadius: '10px',
        padding: '8px 12px', border: `.5px solid ${token('border-l3', 'rgba(0,0,0,.08)')}`,
      },
      error: { color: token('state-error-primary', '#d33'), fontSize: '12px' },
      choices: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0,1fr))', gap: '12px', margin: '18px 0 8px' },
      choiceCard: {
        textAlign: 'left', cursor: 'pointer', borderRadius: '12px', padding: '16px',
        border: `.5px solid ${token('border-l3', 'rgba(0,0,0,.15)')}`,
        background: token('bg-layer-1', '#f8f8fa'), color: 'inherit', font: 'inherit',
        display: 'flex', flexDirection: 'column', gap: '6px',
      },
      choiceTitle: { fontWeight: 600, fontSize: '14px' },
      choiceDesc: { color: token('label-secondary', '#666'), fontSize: '12px', lineHeight: '1.5' },
      field: { display: 'flex', flexDirection: 'column', gap: '6px' },
      label: { fontWeight: 500, fontSize: '12px' },
      input: {
        borderRadius: '8px', border: `.5px solid ${token('border-l3', 'rgba(0,0,0,.18)')}`,
        background: token('bg-base', '#fff'), color: 'inherit', font: 'inherit',
        padding: '7px 10px', fontSize: '13px', boxSizing: 'border-box',
        width: '100%', minWidth: 0, maxWidth: '100%',
      },
      row: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' },
      memberRow: {
        display: 'grid',
        gridTemplateColumns: MEMBER_GRID_WIDE,
        gap: '8px', alignItems: 'center',
        padding: '10px 12px', borderRadius: '10px',
        border: `.5px solid ${token('border-l3', 'rgba(0,0,0,.1)')}`,
        minWidth: 0, boxSizing: 'border-box',
      },
      memberRowCompact: {
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr)',
        gap: '8px', alignItems: 'stretch',
        padding: '10px 12px', borderRadius: '10px',
        border: `.5px solid ${token('border-l3', 'rgba(0,0,0,.1)')}`,
        minWidth: 0, boxSizing: 'border-box',
      },
      memberHead: {
        display: 'grid',
        gridTemplateColumns: MEMBER_GRID_WIDE,
        gap: '8px', alignItems: 'center', padding: '0 12px',
        color: token('label-tertiary', '#888'), fontSize: '11px',
      },
      fieldLabel: { fontWeight: 500, fontSize: '11px', color: token('label-tertiary', '#888') },
      actions: { display: 'flex', gap: '8px', justifyContent: 'flex-end', alignItems: 'center', flexWrap: 'wrap', marginTop: '16px' },
      button: {
        cursor: 'pointer', borderRadius: '8px', border: `.5px solid ${token('border-l3', 'rgba(0,0,0,.15)')}`,
        background: token('bg-layer-1', '#fff'), color: 'inherit', font: 'inherit',
        padding: '6px 12px', fontSize: '12px',
      },
      primary: {
        cursor: 'pointer', borderRadius: '8px', border: 'none',
        background: token('state-business-primary', '#4d6bfe'), color: '#fff',
        font: 'inherit', padding: '7px 14px', fontSize: '12px',
      },
      danger: { color: token('state-error-primary', '#d33') },
      headerButton: {
        cursor: 'pointer', borderRadius: '8px', border: `.5px solid ${token('border-l3', 'rgba(0,0,0,.15)')}`,
        background: token('bg-layer-1', 'transparent'), color: token('label-secondary', '#666'),
        font: 'inherit', padding: '4px 10px', fontSize: '12px',
      },
    }

    function createStore(getRemote, getWorkspace) {
      let snapshot = { view: null, groupId: null, workspaceId: null, catalog: null, busy: false, error: '', startArgs: [] }
      let startOriginal = null
      let preferredWorkspaceId = null
      const listeners = new Set()
      const emit = () => { for (const fn of [...listeners]) fn() }
      const patch = (next) => { snapshot = { ...snapshot, ...next }; emit() }
      return {
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
        getSnapshot() { return snapshot },
        getRemote,
        getWorkspace,
        setStartOriginal(fn) { startOriginal = fn },
        startSession() { return startOriginal?.(...snapshot.startArgs) },
        openChoice(startArgs = []) { patch({ view: 'choice', startArgs, error: '' }) },
        close() { patch({ view: null, error: '', busy: false }) },
        async loadCatalog(workspaceIdArg) {
          try {
            const remote = getRemote()
            const base = await unwrap(remote.catalog({}))
            const workspaceId = workspaceIdArg || preferredWorkspaceId || base.workspaces?.[0]?.id || ''
            const catalog = workspaceId ? await unwrap(remote.catalog({ workspaceId })) : base
            preferredWorkspaceId = workspaceId
            patch({ catalog, workspaceId, error: '' })
            return catalog
          } catch (error) {
            patch({ error: String(error?.message ?? error) })
            return null
          }
        },
        async openCreate() { patch({ view: 'create', error: '' }); await this.loadCatalog() },
        async openEdit(groupId) {
          patch({ view: 'edit', groupId, error: '' })
          const base = await this.loadCatalog()
          const group = base?.groups?.find((item) => item.id === groupId)
          if (group) await this.loadCatalog(group.workspaceId)
        },
        setWorkspace(workspaceId) { return this.loadCatalog(workspaceId) },
        setBusy(busy) { patch({ busy }) },
        setError(error) { patch({ error }) },
      }
    }

    function GroupForm({ store, t, initial }) {
      const snap = useSyncExternalStore(store.subscribe, store.getSnapshot)
      const compact = useViewportWidth() < COMPACT_BREAKPOINT
      const catalog = snap.catalog
      const [title, setTitle] = useState(initial?.title ?? '')
      const [mode, setMode] = useState(initial?.mode ?? 'dispatch')
      const [groupPreset, setGroupPreset] = useState(initial?.agentPreset ?? '')
      const [members, setMembers] = useState([])
      const [drafts, setDrafts] = useState([])
      const [error, setError] = useState('')
      const draftSeq = useRef(0)
      const workspaceRef = useRef(null)

      const makeDraft = (name) => ({
        key: `new-${Date.now()}-${++draftSeq.current}`,
        displayName: name,
        agentPreset: null,
      })

      useEffect(() => {
        if (!catalog) return
        const prev = new Map((initial?.members ?? []).map((m) => [m.sessionId, m]))
        const list = (catalog.sessions ?? [])
          .filter((s) => (catalog.workspaceBySession?.[s.id] ?? snap.workspaceId) === snap.workspaceId)
          .map((s) => ({
            sessionId: s.id,
            sessionTitle: s.title || s.id.slice(0, 8),
            selected: initial ? prev.has(s.id) : false,
            displayName: prev.get(s.id)?.displayName ?? (s.title || s.id.slice(0, 8)),
            agentPreset: prev.get(s.id)?.agentPreset ?? null,
          }))
        if (initial) {
          for (const member of initial.members ?? []) {
            if (!list.some((row) => row.sessionId === member.sessionId)) {
              list.push({
                sessionId: member.sessionId,
                sessionTitle: member.displayName || member.sessionId.slice(0, 8),
                selected: true,
                displayName: member.displayName || member.sessionId.slice(0, 8),
                agentPreset: member.agentPreset ?? null,
              })
            }
          }
        }
        setMembers(list)
        if (workspaceRef.current !== snap.workspaceId) {
          workspaceRef.current = snap.workspaceId
          if (!initial && list.length === 0) {
            setDrafts([makeDraft('开发'), makeDraft('测试')])
          } else {
            setDrafts([])
          }
        }
      }, [catalog, snap.workspaceId, initial])

      const selected = members.filter((m) => m.selected)
      const selectedIds = selected.map((m) => m.sessionId)
      const totalCount = selectedIds.length + drafts.length

      const addDraft = () => {
        setDrafts((prev) => [...prev, makeDraft(`成员 ${selectedIds.length + prev.length + 1}`)])
      }
      const removeDraft = (key) => setDrafts((prev) => prev.filter((d) => d.key !== key))

      const submit = async () => {
        setError('')
        store.setBusy(true)
        try {
          let finalDrafts = drafts
          if (selectedIds.length + finalDrafts.length < 2) {
            const needed = 2 - selectedIds.length - finalDrafts.length
            const usedNames = new Set([
              ...selected.map((m) => m.displayName),
              ...drafts.map((d) => d.displayName),
            ].filter(Boolean))
            const nextDraftName = (index) => {
              const base = ['开发', '测试'][index % 2] ?? `成员 ${index + 1}`
              let candidate = base
              let suffix = 2
              while (usedNames.has(candidate)) candidate = `${base} (${suffix++})`
              usedNames.add(candidate)
              return candidate
            }
            finalDrafts = [
              ...finalDrafts,
              ...Array.from({ length: needed }, (_, index) =>
                makeDraft(nextDraftName(finalDrafts.length + index))),
            ]
          }
          const payload = {
            title: title.trim() || '新群聊',
            workspaceId: snap.workspaceId,
            mode,
            agentPreset: groupPreset || null,
            existingMembers: selected.map((m) => ({
              sessionId: m.sessionId, displayName: m.displayName, agentPreset: m.agentPreset,
            })),
            newMembers: finalDrafts.map((d) => ({
              tempId: d.key, displayName: d.displayName, agentPreset: d.agentPreset,
            })),
          }
          const remote = store.getRemote()
          if (initial) await unwrap(remote.updateGroup({ groupId: initial.id, ...payload }))
          else {
            const res = await unwrap(remote.createGroup(payload))
            store.close()
            store.getWorkspace()?.openSession?.(res.sessionId)
            return
          }
          store.close()
        } catch (err) {
          setError(String(err?.message ?? err))
        } finally {
          store.setBusy(false)
        }
      }

      const headerStyle = compact ? { ...styles.dialogHeader, padding: '14px 14px 0' } : styles.dialogHeader
      const bodyStyle = compact ? { ...styles.dialogBody, padding: '0 14px 2px' } : styles.dialogBody
      const footerStyle = compact ? { ...styles.dialogFooter, padding: '12px 14px 14px' } : styles.dialogFooter

      if (!catalog) {
        return h('div', { style: styles.dialog },
          h('div', { style: headerStyle }, h('div', { style: styles.title }, initial ? t('editGroup') : t('newGroup'))),
          h('div', { style: bodyStyle }, h('div', { style: styles.hint }, snap.error || '加载中…')),
          h('div', { style: footerStyle },
            h('div', { style: { ...styles.actions, marginTop: 0 } }, h('button', { style: styles.button, onClick: () => store.close() }, t('cancel'))),
          ),
        )
      }

      return h('div', { style: styles.dialog },
        h('div', { style: headerStyle },
          h('div', { style: styles.title }, initial ? t('editGroup') : t('newGroup')),
        ),
        h('div', { style: bodyStyle },
          h('div', { style: { ...styles.hintBox, marginTop: '10px' } }, t('roleHint')),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px', marginTop: '14px', minWidth: 0 } },
            h('div', { style: { ...styles.field, minWidth: 0 } },
              h('label', { style: styles.label }, t('title')),
              h('input', { style: styles.input, value: title, onChange: (e) => setTitle(e.target.value), placeholder: '例如：项目协作群' }),
            ),
            h('div', { style: styles.row },
              h('div', { style: { ...styles.field, flex: 1, minWidth: compact ? 0 : '200px' } },
                h('label', { style: styles.label }, t('workspace')),
                h('select', {
                  key: String(snap.workspaceId || ''),
                  style: styles.input, value: snap.workspaceId || catalog.workspaces?.[0]?.id || '',
                  onChange: (e) => store.setWorkspace(e.target.value),
                  disabled: Boolean(initial),
                }, (catalog.workspaces ?? []).map((w) => h('option', { key: w.id, value: w.id }, w.title))),
              ),
              h('div', { style: { ...styles.field, minWidth: 0 } },
                h('label', { style: styles.label }, t('mode')),
                h('select', { style: styles.input, value: mode, onChange: (e) => setMode(e.target.value) },
                  h('option', { value: 'dispatch' }, t('modeDispatch')),
                  h('option', { value: 'free' }, t('modeFree')),
                ),
              ),
            ),
            h('div', { style: { ...styles.field, minWidth: 0 } },
              h('label', { style: styles.label }, t('moderatorPreset')),
              h('select', { style: styles.input, value: groupPreset, onChange: (e) => setGroupPreset(e.target.value) },
                h('option', { value: '' }, t('inheritPreset')),
                (catalog.presets ?? []).map((preset) => h('option', { key: preset.id, value: preset.id }, preset.name)),
              ),
            ),
            h('div', { style: { ...styles.field, minWidth: 0 } },
              h('div', { style: { ...styles.row, justifyContent: 'space-between' } },
                h('label', { style: styles.label }, `${t('members')}（${totalCount}）`),
                h('button', { type: 'button', style: { ...styles.button, maxWidth: '100%' }, onClick: addDraft }, `+ ${t('addNewMember')}`),
              ),
              members.length === 0
                ? h('div', { style: styles.hint }, t('noSessionsHint'))
                : null,
              h('div', { style: compact ? { ...styles.memberHead, display: 'none' } : styles.memberHead },
                h('span', null, ''),
                h('span', null, t('sourceCol')),
                h('span', null, t('nameCol')),
                h('span', null, t('presetCol')),
                h('span', null, ''),
              ),
              (members.length > 0 || drafts.length > 0) && h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 } },
                members.map((member) => h('div', {
                  key: member.sessionId,
                  style: compact ? styles.memberRowCompact : styles.memberRow,
                  'data-member-row': 'existing',
                },
                  ...(compact ? [
                    h('div', { key: 'src', style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 } },
                      h('input', {
                        type: 'checkbox', checked: member.selected,
                        style: { width: '16px', minWidth: '16px', margin: 0, flexShrink: 0 },
                        onChange: (e) => setMembers((prev) => prev.map((m) =>
                          m.sessionId === member.sessionId ? { ...m, selected: e.target.checked } : m)),
                      }),
                      h('span', {
                        style: { fontSize: '12px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
                        title: member.sessionId,
                      }, `${t('sourceCol')}：${member.sessionTitle || ''}`),
                    ),
                    h('label', { key: 'name', style: { ...styles.field, minWidth: 0 } },
                      h('span', { style: styles.fieldLabel }, t('nameCol')),
                      h('input', {
                        style: { ...styles.input, width: '100%' }, value: member.displayName,
                        disabled: !member.selected,
                        onChange: (e) => setMembers((prev) => prev.map((m) =>
                          m.sessionId === member.sessionId ? { ...m, displayName: e.target.value } : m)),
                        placeholder: t('displayName'),
                      }),
                    ),
                    h('label', { key: 'preset', style: { ...styles.field, minWidth: 0 } },
                      h('span', { style: styles.fieldLabel }, t('presetCol')),
                      h('select', {
                        style: { ...styles.input, width: '100%' },
                        value: member.agentPreset ?? '',
                        disabled: !member.selected,
                        onChange: (e) => setMembers((prev) => prev.map((m) =>
                          m.sessionId === member.sessionId ? { ...m, agentPreset: e.target.value || null } : m)),
                      },
                        h('option', { value: '' }, t('inheritPreset')),
                        (catalog.presets ?? []).map((preset) =>
                          h('option', { key: preset.id, value: preset.id }, preset.name)),
                      ),
                    ),
                  ] : [
                    h('input', {
                      type: 'checkbox', checked: member.selected,
                      style: { width: '16px', minWidth: 0, margin: 0 },
                      onChange: (e) => setMembers((prev) => prev.map((m) =>
                        m.sessionId === member.sessionId ? { ...m, selected: e.target.checked } : m)),
                    }),
                    h('span', {
                      style: { fontSize: '12px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
                      title: member.sessionId,
                    }, member.sessionTitle || ''),
                    h('input', {
                      style: { ...styles.input, width: '100%' }, value: member.displayName,
                      disabled: !member.selected,
                      onChange: (e) => setMembers((prev) => prev.map((m) =>
                        m.sessionId === member.sessionId ? { ...m, displayName: e.target.value } : m)),
                      placeholder: t('displayName'),
                    }),
                    h('select', {
                      style: { ...styles.input, width: '100%' },
                      value: member.agentPreset ?? '',
                      disabled: !member.selected,
                      onChange: (e) => setMembers((prev) => prev.map((m) =>
                        m.sessionId === member.sessionId ? { ...m, agentPreset: e.target.value || null } : m)),
                    },
                      h('option', { value: '' }, t('inheritPreset')),
                      (catalog.presets ?? []).map((preset) =>
                        h('option', { key: preset.id, value: preset.id }, preset.name)),
                    ),
                    h('span', null, ''),
                  ]))),
                drafts.map((draft, index) => h('div', {
                  key: draft.key,
                  style: compact ? styles.memberRowCompact : styles.memberRow,
                  'data-member-row': 'draft',
                },
                  ...(compact ? [
                    h('div', { key: 'head', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', minWidth: 0 } },
                      h('span', { style: { ...styles.hint, minWidth: 0 } }, `${t('sourceCol')}：${t('newSessionTag')} ${index + 1}`),
                      h('button', {
                        type: 'button',
                        style: { ...styles.button, padding: '4px 8px', flexShrink: 0 },
                        onClick: () => removeDraft(draft.key),
                        title: '移除',
                      }, '×'),
                    ),
                    h('label', { key: 'name', style: { ...styles.field, minWidth: 0 } },
                      h('span', { style: styles.fieldLabel }, t('nameCol')),
                      h('input', {
                        style: { ...styles.input, width: '100%' }, value: draft.displayName,
                        onChange: (e) => setDrafts((prev) => prev.map((d) =>
                          d.key === draft.key ? { ...d, displayName: e.target.value } : d)),
                        placeholder: t('displayName'),
                      }),
                    ),
                    h('label', { key: 'preset', style: { ...styles.field, minWidth: 0 } },
                      h('span', { style: styles.fieldLabel }, t('presetCol')),
                      h('select', {
                        style: { ...styles.input, width: '100%' },
                        value: draft.agentPreset ?? '',
                        onChange: (e) => setDrafts((prev) => prev.map((d) =>
                          d.key === draft.key ? { ...d, agentPreset: e.target.value || null } : d)),
                      },
                        h('option', { value: '' }, t('inheritPreset')),
                        (catalog.presets ?? []).map((preset) =>
                          h('option', { key: preset.id, value: preset.id }, preset.name)),
                      ),
                    ),
                  ] : [
                    h('span', { style: { textAlign: 'center', color: token('state-business-primary', '#4d6bfe') } }, '+'),
                    h('span', { style: { ...styles.hint, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, `${t('newSessionTag')} ${index + 1}`),
                    h('input', {
                      style: { ...styles.input, width: '100%' }, value: draft.displayName,
                      onChange: (e) => setDrafts((prev) => prev.map((d) =>
                        d.key === draft.key ? { ...d, displayName: e.target.value } : d)),
                      placeholder: t('displayName'),
                    }),
                    h('select', {
                      style: { ...styles.input, width: '100%' },
                      value: draft.agentPreset ?? '',
                      onChange: (e) => setDrafts((prev) => prev.map((d) =>
                        d.key === draft.key ? { ...d, agentPreset: e.target.value || null } : d)),
                    },
                      h('option', { value: '' }, t('inheritPreset')),
                      (catalog.presets ?? []).map((preset) =>
                        h('option', { key: preset.id, value: preset.id }, preset.name)),
                    ),
                    h('button', {
                      type: 'button',
                      style: { ...styles.button, padding: '4px 8px' },
                      onClick: () => removeDraft(draft.key),
                      title: '移除',
                    }, '×'),
                  ]))),
              ),
              members.length > 0 && totalCount < 2 && h('div', { style: styles.hint }, t('autoCreateHint')),
            ),
            error && h('div', { style: styles.error }, error),
            snap.error && h('div', { style: styles.error }, snap.error),
          ),
        ),
        h('div', { style: footerStyle },
          h('div', { style: { ...styles.actions, marginTop: 0 } },
            initial && h('button', {
              style: { ...styles.button, ...styles.danger },
              disabled: snap.busy,
              onClick: async () => {
                if (!window.confirm(t('confirmDelete'))) return
                store.setBusy(true)
                try {
                  const res = await unwrap(store.getRemote().deleteGroup({ groupId: initial.id }))
                  if (!res?.deleted) throw new Error('删除失败：群聊不存在或已被删除。')
                  store.close()
                } catch (err) { setError(String(err?.message ?? err)) }
                finally { store.setBusy(false) }
              },
            }, t('deleteGroup')),
            h('button', { style: styles.button, onClick: () => store.close() }, t('cancel')),
            h('button', { style: styles.primary, disabled: snap.busy, onClick: submit },
              snap.busy ? '…' : initial ? t('save') : t('create')),
          ),
        ),
      )
    }

    function Overlay({ store, t }) {
      const snap = useSyncExternalStore(store.subscribe, store.getSnapshot)
      const compact = useViewportWidth() < COMPACT_BREAKPOINT
      const [initial, setInitial] = useState(null)
      const [groupStatus, setGroupStatus] = useState(null)
      const [loadError, setLoadError] = useState('')

      useEffect(() => {
        let cancelled = false
        setLoadError('')
        if (snap.view === 'edit' && snap.groupId) {
          setInitial(null)
          setGroupStatus(null)
          unwrap(store.getRemote().getGroup({ groupId: snap.groupId })).then((res) => {
            if (cancelled) return
            if (!res?.group) {
              setLoadError('群聊不存在或已被删除。')
              return
            }
            setInitial(res?.group ?? null)
            setGroupStatus(res)
          }).catch((err) => {
            if (cancelled) return
            setInitial(null)
            setGroupStatus(null)
            setLoadError(String(err?.message ?? err))
          })
        } else if (snap.view === 'create') {
          setInitial(null)
          setGroupStatus(null)
          setLoadError('')
        }
        return () => { cancelled = true }
      }, [snap.view, snap.groupId])

      if (!snap.view) return null
      const backdropStyle = compact ? { ...styles.backdrop, padding: '12px' } : styles.backdrop
      const headerStyle = compact ? { ...styles.dialogHeader, padding: '14px 14px 0' } : styles.dialogHeader
      const bodyStyle = compact ? { ...styles.dialogBody, padding: '0 14px 2px' } : styles.dialogBody
      const footerStyle = compact ? { ...styles.dialogFooter, padding: '12px 14px 14px' } : styles.dialogFooter

      if (snap.view === 'choice') {
        return h('div', {
          style: backdropStyle,
          onClick: () => { if (!snap.busy) store.close() },
        },
          h('div', { style: { ...styles.dialog, width: 'min(460px, 100%)' }, onClick: (e) => e.stopPropagation() },
            h('div', { style: headerStyle },
              h('div', { style: styles.title }, t('choiceTitle')),
              h('div', { style: styles.hint }, t('choiceDesc')),
            ),
            h('div', { style: bodyStyle },
              h('div', {
                style: { ...styles.choices, gridTemplateColumns: compact ? 'minmax(0, 1fr)' : 'repeat(2, minmax(0,1fr))' },
              },
                h('button', {
                  style: { ...styles.choiceCard, minWidth: 0, ...(compact ? { padding: '12px' } : {}) },
                  onClick: () => { store.close(); store.startSession() },
                },
                  h('span', { style: styles.choiceTitle }, t('choiceSession')),
                  h('span', { style: styles.choiceDesc }, t('choiceSessionDesc')),
                ),
                h('button', {
                  style: { ...styles.choiceCard, minWidth: 0, ...(compact ? { padding: '12px' } : {}) },
                  onClick: () => { void store.openCreate() },
                },
                  h('span', { style: styles.choiceTitle }, t('choiceGroup')),
                  h('span', { style: styles.choiceDesc }, t('choiceGroupDesc')),
                ),
              ),
            ),
            h('div', { style: footerStyle },
              h('div', { style: { ...styles.actions, marginTop: 0 } },
                h('button', { style: styles.button, onClick: () => store.close() }, t('cancel')),
              ),
            ),
          ),
        )
      }
      return h('div', {
        style: backdropStyle,
        onClick: () => { if (!snap.busy) store.close() },
      },
        h('div', { style: styles.overlayColumn, onClick: (e) => e.stopPropagation() },
          snap.view === 'edit' && !initial
            ? h('div', { style: styles.dialog },
                h('div', { style: headerStyle }, h('div', { style: styles.title }, t('editGroup'))),
                h('div', { style: bodyStyle }, h('div', { style: styles.hint }, loadError || '加载中…')),
                loadError && h('div', { style: footerStyle },
                  h('div', { style: { ...styles.actions, marginTop: 0 } },
                    h('button', { style: styles.button, onClick: () => store.close() }, t('cancel'))),
                ),
              )
            : h(GroupForm, {
                store,
                t,
                initial,
                key: initial?.id ?? 'new-group',
              }),
          snap.view === 'edit' && groupStatus?.active && h('div', { style: { flexShrink: 0, maxWidth: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '6px', marginTop: '10px' } },
            h('button', {
              style: styles.primary,
              onClick: async () => {
                store.setError('')
                try {
                  const res = await unwrap(store.getRemote().stopRun({ groupId: snap.groupId }))
                  if (!res?.stopped) throw new Error('停止失败：群聊不存在或已结束。')
                  store.close()
                } catch (err) {
                  store.setError(String(err?.message ?? err))
                }
              },
            }, t('stop')),
            snap.error && h('div', { style: styles.error }, snap.error),
          ),
        ),
      )
    }

    /** Slot component on group session headers: settings + stop round. */
    function GroupHeaderAction({ store, sessionId, t }) {
      const [group, setGroup] = useState(null)
      const [active, setActive] = useState(false)
      useEffect(() => {
        if (!sessionId) return undefined
        let cancelled = false
        let inFlight = false
        let timer = null
        const load = async () => {
          if (inFlight) return
          inFlight = true
          try {
            const res = await unwrap(store.getRemote().groupForSession({ sessionId }))
            if (cancelled) return
            const next = res?.group ?? null
            setGroup((prev) => (prev && next && prev.id === next.id
              && prev.title === next.title && prev.mode === next.mode && prev.memberCount === next.memberCount
              ? prev : next))
            setActive(Boolean(res?.active))
            if (!next && timer) { clearInterval(timer); timer = null }
          } catch {} finally { inFlight = false }
        }
        void load()
        timer = setInterval(load, 2500)
        return () => { cancelled = true; if (timer) clearInterval(timer) }
      }, [sessionId, store])
      if (!group) return null
      return h('div', { style: styles.row },
        active && h('span', { style: styles.hint }, t('running')),
        active && h('button', {
          style: styles.headerButton,
          onClick: () => {
            void unwrap(store.getRemote().stopRun({ groupId: group.id }))
              .then((res) => {
                if (!res?.stopped) throw new Error('停止失败：群聊不存在或已结束。')
                setActive(false)
              })
              .catch((err) => { console.error('[dsh-group-chat] 停止本轮失败:', err) })
          },
        }, t('stop')),
        h('button', { style: styles.headerButton, onClick: () => { void store.openEdit(group.id) } }, t('editGroup')),
      )
    }

    return {
      inject: ['remote', 'slots', 'locale', 'uiWorkspace'],
      async apply(ctx) {
        let disposeRemote = null
        let injectFiber = null
        let remote = null
        let workspaceService = null
        const store = createStore(() => remote, () => workspaceService)
        const t = (key, locale) => {
          const id = locale?.getLocale?.()?.id
          const current = id && id.startsWith('en') ? dict.en : dict.zh
          return current[key] ?? key
        }
        try {
          disposeRemote = await ctx.remote.$mount(GROUP_CHAT_REMOTE)
          injectFiber = ctx.inject(['remote.groupChat', 'slots', 'locale', 'uiWorkspace'], (child) => {
            remote = child.remote?.groupChat ?? null
            workspaceService = child.uiWorkspace ?? null
            const tr = (key) => t(key, child.locale)
            child.effect(() => child.locale.register(NS, { zh: dict.zh, en: dict.en }), 'dsh-group-chat: locale')

            // Intercept every "New session" entry point by wrapping uiWorkspace.startSession.
            const originalStart = child.uiWorkspace?.startSession?.bind(child.uiWorkspace)
            if (originalStart) {
              store.setStartOriginal(originalStart)
              child.uiWorkspace.startSession = (...args) => store.openChoice(args)
            }

            const overlayDisposer = child.slots.inject('shell.overlay', () => child.slots.register(
              { name: 'shell.overlay', id: 'dsh-group-chat-choice', order: 50 },
              () => h(Overlay, { store, t: tr }),
            ))

            const headerDisposer = child.slots.inject('conversation.session.header.actions', () => child.slots.register(
              { name: 'conversation.session.header.actions', id: 'dsh-group-chat-header', order: 40 },
              ({ sessionId }) => h(GroupHeaderAction, { store, sessionId, t: tr }),
            ))
            return () => {
              headerDisposer()
              overlayDisposer()
              if (originalStart) {
                try { delete child.uiWorkspace.startSession }
                catch { child.uiWorkspace.startSession = originalStart }
              }
            }
          })
          await injectFiber
          return async () => {
            await injectFiber?.()
            await disposeRemote?.()
          }
        } catch (error) {
          console.error('[dsh-group-chat] 客户端挂载失败:', error)
          await disposeRemote?.()
        }
      },
    }
  },
})
