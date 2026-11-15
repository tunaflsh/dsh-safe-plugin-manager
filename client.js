/**
 * dsh-safe-plugin-manager — client half.
 *
 * A "Pending installs" row in the left sidebar. Its icon carries a dot while
 * an install waits for a restart (red once verification fails), and its panel
 * offers Stage and Drop for queued entries.
 */

window.__ModuleLoader__.load({
  id: 'dsh-safe-plugin-manager',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const SLOT_ID = 'safe-install'
    const zh = () => (navigator.language || '').toLowerCase().startsWith('zh')
    const text = (en, cn) => (zh() ? cn : en)

    let navigate = () => {}

    function sessionLabel(entry) {
      const title = String(entry.sessionTitle ?? '').trim()
      if (title !== '') return title.length > 40 ? `${title.slice(0, 40)}…` : title
      return String(entry.actor?.session ?? '')
    }

    /* One queue state shared by the sidebar dot and the panel, so opening the
     * panel refreshes both. */
    const store = { entries: [], listeners: new Set(), loaded: false, startupTimer: null }

    async function refreshQueue() {
      try {
        const response = await fetch('safe-install/status', { headers: { accept: 'application/json' } })
        if (!response.ok) return
        const body = await response.json()
        store.entries = Array.isArray(body?.entries) ? body.entries : []
        store.loaded = true
        for (const listener of store.listeners) listener(store.entries)
      } catch {
        /* the host may be restarting; keep the last state */
      }
    }

    /**
     * Startup verification runs a couple of seconds after the host mounts, so a
     * single page-load fetch can miss it. Refetch once shortly after a start,
     * and whenever the page becomes visible again.
     */
    function scheduleStartupRefresh() {
      if (store.startupTimer !== null) return
      store.startupTimer = setTimeout(() => {
        store.startupTimer = null
        void refreshQueue()
      }, 4_000)
    }

    function useEntries(refreshOnMount = false) {
      const [entries, setEntries] = React.useState(store.entries)
      React.useEffect(() => {
        const listener = (next) => setEntries(next)
        store.listeners.add(listener)
        if (!store.loaded) {
          void refreshQueue()
          scheduleStartupRefresh()
        } else if (refreshOnMount) {
          void refreshQueue()
        }
        const onVisible = () => {
          if (document.visibilityState === 'visible') void refreshQueue()
        }
        document.addEventListener('visibilitychange', onVisible)
        return () => {
          store.listeners.delete(listener)
          document.removeEventListener('visibilitychange', onVisible)
        }
      }, [refreshOnMount])
      return [entries, refreshQueue]
    }

    const dotState = (entries) => {
      if (entries.some((entry) => entry.state === 'failed' || entry.state === 'stale')) return 'error'
      if (entries.some((entry) => entry.state === 'restart-required' || entry.state === 'pending')) return 'warn'
      return null
    }

    const styles = {
      panel: {
        padding: '28px 32px',
        maxWidth: '760px',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px',
        lineHeight: '20px',
      },
      head: { fontSize: '16px', fontWeight: '600', margin: '0 0 4px' },
      subhead: { color: 'var(--dsw-alias-label-secondary)', margin: '0 0 18px' },
      list: { listStyle: 'none', padding: 0, margin: 0, borderTop: '1px solid var(--dsw-alias-border-l1)' },
      row: {
        display: 'flex',
        alignItems: 'flex-start',
        gap: '12px',
        padding: '12px 0',
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
      },
      body: { flex: '1 1 auto', minWidth: 0 },
      nameRow: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      name: { fontWeight: '600' },
      mode: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
      meta: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' },
      problems: { color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px', marginTop: '4px' },
      session: {
        display: 'block',
        marginTop: '2px',
        padding: 0,
        border: 'none',
        background: 'transparent',
        color: 'var(--dsw-alias-link)',
        fontSize: '12px',
        lineHeight: '18px',
        cursor: 'pointer',
      },
      headRow: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '12px',
      },
      actions: {
        display: 'flex',
        flex: '0 0 auto',
        gap: '6px',
      },
      button: {
        flex: '0 0 auto',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        borderRadius: '8px',
        padding: '4px 10px',
        fontSize: '12px',
        cursor: 'pointer',
      },
      empty: { color: 'var(--dsw-alias-label-secondary)', padding: '28px 32px', fontSize: '13px' },
    }

    function Glyph(props) {
      const [entries] = useEntries()
      const size = props?.size ?? 16
      const state = dotState(entries)
      const color =
        state === 'warn'
          ? 'var(--dsw-alias-state-warn-primary)'
          : state === 'error'
            ? 'var(--dsw-alias-state-error-primary)'
            : null
      return h(
        'span',
        { style: { position: 'relative', display: 'inline-flex', lineHeight: 0 } },
        h(
          'svg',
          { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
          h('rect', {
            x: 2.8,
            y: 4.6,
            width: 10.4,
            height: 8.6,
            rx: 1.6,
            stroke: 'currentColor',
            strokeWidth: 1.4,
          }),
          h('path', {
            d: 'M8 1.4v5.4m-2.2-2.2L8 6.8l2.2-2.2',
            stroke: 'currentColor',
            strokeWidth: 1.4,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
          }),
        ),
        color
          ? h('span', {
              style: {
                position: 'absolute',
                top: '-1px',
                right: '-2px',
                width: '6px',
                height: '6px',
                borderRadius: '50%',
                background: color,
              },
              'aria-label': text('Restart pending', '待重启'),
            })
          : null,
      )
    }

    async function post(url, body) {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      })
      if (!response.ok) {
        const payload = await response.json().catch(() => null)
        throw new Error(payload?.error ?? `${url} failed (${response.status})`)
      }
      return response.json().catch(() => null)
    }

    function QueueRow({ entry, onChanged }) {
      const [busy, setBusy] = React.useState(null)
      const [error, setError] = React.useState(null)
      const run = async (action, url) => {
        setBusy(action)
        setError(null)
        try {
          await post(url, { id: entry.id })
          onChanged?.()
        } catch (cause) {
          setError(String(cause?.message ?? cause))
        } finally {
          setBusy(null)
        }
      }
      const messages = (entry.verification?.problems ?? []).map((problem) => problem.message).filter(Boolean)
      const label = entry.name
        ? `${entry.name}${entry.version ? `@${entry.version}` : ''}`
        : entry.target ?? 'install'
      const status =
        entry.state === 'pending'
          ? text('Queued', '已排队')
          : entry.state === 'restart-required'
            ? text('Staged', '已暂存')
            : entry.state === 'live'
              ? text('Live', '已生效')
              : null
      const problem =
        entry.state === 'failed' || entry.state === 'stale'
          ? messages.join('; ') || text('verification failed', '校验失败')
          : null

      return h(
        'li',
        { style: styles.row },
        h(
          'div',
          { style: styles.body },
          h(
            'div',
            { style: styles.nameRow },
            h('span', { style: styles.name, children: label }),
            entry.mode ? h('span', { style: styles.mode, children: entry.mode }) : null,
          ),
          problem
            ? h('div', { style: styles.problems, children: problem })
            : status
              ? h('div', { style: styles.meta, children: status })
              : null,
          entry.reason ? h('div', { style: styles.meta, children: entry.reason }) : null,
          entry.actor?.session
            ? h(
                'button',
                { type: 'button', style: styles.session, onClick: () => navigate(entry.actor.session) },
                sessionLabel(entry),
              )
            : null,
          error ? h('div', { style: styles.problems, children: error }) : null,
        ),
        h(
          'div',
          { style: styles.actions },
          entry.state === 'pending'
            ? h(
                'button',
                { type: 'button', style: styles.button, disabled: busy !== null, onClick: () => run('stage', 'safe-install/stage') },
                busy === 'stage' ? text('Staging…', '暂存中…') : text('Stage', '暂存'),
              )
            : null,
          entry.state === 'pending' || entry.state === 'failed' || entry.state === 'stale'
            ? h(
                'button',
                { type: 'button', style: styles.button, disabled: busy !== null, onClick: () => run('drop', 'safe-install/drop') },
                busy === 'drop' ? text('Dropping…', '丢弃中…') : text('Drop', '丢弃'),
              )
            : null,
        ),
      )
    }

    function Panel() {
      const [entries, reload] = useEntries(true)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      const pending = entries.filter((entry) => entry.state === 'pending').length
      const droppable = entries.filter(
        (entry) => entry.state === 'pending' || entry.state === 'failed' || entry.state === 'stale',
      ).length
      const stageAll = async () => {
        setBusy(true)
        setError(null)
        try {
          await post('safe-install/stage-all')
          reload()
        } catch (cause) {
          setError(String(cause?.message ?? cause))
        } finally {
          setBusy(false)
        }
      }
      const dropAll = async () => {
        setBusy(true)
        setError(null)
        try {
          await post('safe-install/drop-all')
          reload()
        } catch (cause) {
          setError(String(cause?.message ?? cause))
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        { style: styles.panel },
        h(
          'div',
          { style: styles.headRow },
          h('h2', { style: styles.head, children: text('Pending installs', '待安装') }),
          h(
            'div',
            { style: styles.actions },
            pending > 0
              ? h(
                  'button',
                  { type: 'button', style: styles.button, disabled: busy, onClick: stageAll },
                  busy ? text('Staging…', '暂存中…') : text(`Stage all (${pending})`, `全部暂存（${pending}）`),
                )
              : null,
            droppable > 0
              ? h(
                  'button',
                  { type: 'button', style: styles.button, disabled: busy, onClick: dropAll },
                  busy ? text('Dropping…', '丢弃中…') : text(`Drop all (${droppable})`, `全部丢弃（${droppable}）`),
                )
              : null,
          ),
        ),
        h(
          'p',
          { style: styles.subhead },
          text(
            'safe_install stages immediately and writes the profile. Queued rows left by older versions can still '
              + 'be staged or dropped here. Restart DSH as soon as possible — any recomposition can break DSH. '
              + 'Staged installs cannot be reverted.',
            'safe_install 会立即暂存并写入 profile。旧版本遗留的排队项仍可在这里暂存或丢弃。请尽快重启 DSH——任何重组'
              + '都可能使 DSH 崩溃。已暂存的安装无法还原。',
          ),
        ),
        error ? h('div', { style: styles.problems, children: error }) : null,
        entries.length === 0
          ? h('div', { style: styles.meta, children: text('No pending installs.', '没有待安装项。') })
          : h(
              'ul',
              { style: styles.list },
              entries.map((entry) => h(QueueRow, { key: entry.id, entry, onChanged: reload })),
            ),
      )
    }

    return {
      inject: ['slots', 'uiWorkspace'],
      apply(ctx) {
        /* The host pushes a change notice after every stage, drop and
         * verification; refresh the shared queue when it arrives. */
        try {
          const events = new EventSource('safe-install/events')
          events.onmessage = () => {
            void refreshQueue()
          }
          ctx.effect(() => () => events.close(), 'safe-install: change events')
        } catch {
          /* EventSource is optional; the on-open refresh still works */
        }
        navigate = (id) => {
          try {
            ctx.uiWorkspace?.openSession?.(id)
          } catch {
            /* an unknown session is not worth a crash */
          }
        }
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: SLOT_ID,
              order: 87,
              label: () => text('Pending installs', '待安装'),
            },
            Glyph,
          ),
        )
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: SLOT_ID }, Panel),
        )
      },
    }
  },
})
