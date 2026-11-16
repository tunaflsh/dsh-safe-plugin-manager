/**
 * dsh-safe-plugin-manager — client half.
 *
 * A "Pending installs" row in the left sidebar. Its icon carries a dot while
 * an install waits for a restart (red once verification fails), and its panel
 * is read-only status: the patched plugin_manager stages installs.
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
      if (entries.some((entry) => entry.state === 'restart-required')) return 'warn'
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
              'aria-label': text('Install pending', '待安装'),
            })
          : null,
      )
    }

    function QueueRow({ entry }) {
      const messages = (entry.verification?.problems ?? []).map((problem) => problem.message).filter(Boolean)
      const label = entry.name
        ? `${entry.name}${entry.version ? `@${entry.version}` : ''}`
        : entry.target ?? 'install'
      const status = entry.state === 'restart-required' ? text('Pending', '待生效') : null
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
        ),
      )
    }

    function Panel() {
      const [entries] = useEntries(true)
      return h(
        'div',
        { style: styles.panel },
        h('h2', { style: styles.head, children: text('Pending installs', '待安装') }),
        h(
          'p',
          { style: styles.subhead },
          text(
            'plugin_manager installs activate automatically — a restart is rarely needed. If an entry stays Pending, '
              + 'restarting DSH will apply it. This panel is read-only.',
            'plugin_manager 安装会自动生效，通常无需重启；若条目一直待生效，重启 DSH 必定生效。此面板只读。',
          ),
        ),
        entries.length === 0
          ? h('div', { style: styles.meta, children: text('No installs.', '没有待安装项。') })
          : h(
              'ul',
              { style: styles.list },
              entries.map((entry) => h(QueueRow, { key: entry.id, entry })),
            ),
      )
    }

    return {
      inject: ['slots', 'uiWorkspace'],
      apply(ctx) {
        /* The host pushes a change notice after every install and
         * verification; refresh the shared queue when it arrives. */
        try {
          const events = new EventSource(new URL('safe-install/events', document.baseURI))
          events.onmessage = () => {
            void refreshQueue()
          }
          ctx.effect(() => () => events.close(), 'safe-install: change events')
        } catch {
          /* EventSource is optional; polling below still refreshes */
        }
        /* Fallback for clients whose EventSource stays silent: keep the sidebar
         * dot and panel within a second of the host's state. */
        const poll = setInterval(() => {
          if (document.visibilityState === 'visible') void refreshQueue()
        }, 1_000)
        ctx.effect(() => () => clearInterval(poll), 'safe-install: status polling')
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
