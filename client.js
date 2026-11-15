/**
 * dsh-safe-plugin-manager — client half.
 *
 * A "Restart queue" row in the left sidebar. Its icon carries a dot while an
 * install waits for a restart (red if verification failed), and its panel lists
 * every pending install. Cancelling is an Agent-tool action, not a UI action.
 */

window.__ModuleLoader__.load({
  id: 'dsh-safe-plugin-manager',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const SLOT_ID = 'safe-install'
    const zh = () => (navigator.language || '').toLowerCase().startsWith('zh')
    const text = (en, cn) => (zh() ? cn : en)
    const POLL_MS = 15_000

    function useEntries() {
      const [entries, setEntries] = React.useState([])
      const load = React.useCallback(async () => {
        try {
          const response = await fetch('safe-install/status', { headers: { accept: 'application/json' } })
          if (!response.ok) return
          const body = await response.json()
          setEntries(Array.isArray(body?.entries) ? body.entries : [])
        } catch {
          /* the host may be restarting; keep the last state */
        }
      }, [])
      React.useEffect(() => {
        void load()
        const timer = setInterval(load, POLL_MS)
        return () => clearInterval(timer)
      }, [load])
      return [entries, load]
    }

    const pending = (entries) => entries.some((entry) => entry.state === 'restart-required')
    const failed = (entries) => entries.some((entry) => entry.state === 'failed')

    const styles = {
      glyph: { position: 'relative', display: 'inline-flex', lineHeight: 0 },
      dot: (color) => ({
        position: 'absolute',
        top: '-1px',
        right: '-2px',
        width: '6px',
        height: '6px',
        borderRadius: '50%',
        background: color,
      }),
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
      meta: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' },
      problems: { color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px', marginTop: '4px' },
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
      const [entries, reload] = useEntries()
      const size = props?.size ?? 16
      const color = pending(entries)
        ? 'var(--dsw-alias-state-warn-primary)'
        : failed(entries)
          ? 'var(--dsw-alias-state-error-primary)'
          : null
      return h(
        'span',
        { style: styles.glyph },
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
        color ? h('span', { style: styles.dot(color), 'aria-label': text('Restart pending', '待重启') }) : null,
      )
    }

    let navigate = () => {}

    function sessionLabel(id) {
      const short = String(id ?? '').replace(/^session-/, '').slice(0, 8)
      return short === '' ? '' : text(`Session ${short}`, `会话 ${short}`)
    }

    function QueueRow({ entry, onCancelled }) {
      const [busy, setBusy] = React.useState(false)
      const cancel = async () => {
        setBusy(true)
        try {
          await fetch('safe-install/cancel', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: entry.id }),
          })
          onCancelled?.()
        } catch {
          /* the poll will show the truth */
        } finally {
          setBusy(false)
        }
      }
      const problems = entry.verification?.problems ?? []
      return h(
        'li',
        { style: styles.row },
        h(
          'div',
          { style: styles.body },
          h(
            'div',
            { style: styles.nameRow },
            h('span', {
              style: styles.name,
              children: `${entry.name ?? 'plugin'}${entry.version ? `@${entry.version}` : ''}`,
            }),
            h('span', { style: styles.mode, children: entry.mode === 'new' ? 'new' : 'update' }),
          ),
          entry.state === 'failed'
            ? h('div', { style: styles.meta, children: text('Verification failed', '校验失败') })
            : null,
          entry.reason ? h('div', { style: styles.meta, children: entry.reason }) : null,
          entry.actor?.session
            ? h(
                'button',
                {
                  type: 'button',
                  style: styles.session,
                  onClick: () => navigate(entry.actor.session),
                },
                sessionLabel(entry.actor.session),
              )
            : null,
          entry.state === 'failed' && problems.length > 0
            ? h('div', {
                style: styles.problems,
                children: problems.map((problem) => problem.message).join('; '),
              })
            : null,
        ),
        h(
          'button',
          { type: 'button', style: styles.button, disabled: busy, onClick: cancel },
          text('Cancel', '取消'),
        ),
      )
    }

    function Panel() {
      const [entries, reload] = useEntries()

      if (entries.length === 0) {
        return h('div', { style: styles.empty }, text('The restart queue is empty.', '重启队列为空。'))
      }

      return h(
        'div',
        { style: styles.panel },
        h('h2', { style: styles.head }, text('Restart queue', '待重启队列')),
        h(
          'p',
          { style: styles.subhead },
          text(
            'Installs below require DSH restart.',
            '下列安装需要重启 DSH 后才能完成。',
          ),
        ),
        h(
          'ul',
          { style: styles.list },
          entries.map((entry) =>
            h(QueueRow, { key: entry.id, entry, onCancelled: reload }),
          ),
        ),
      )
    }

    return {
      inject: ['slots', 'uiWorkspace'],
      apply(ctx) {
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
              label: () => text('Restart queue', '待重启队列'),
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
