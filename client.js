/**
 * dsh-safe-plugin-manager — client half.
 *
 * A "Pending installs" row in the left sidebar. Its icon carries a dot while
 * the queue has work (red when verification failed), and its panel lets the
 * user apply or drop staged installs.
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

    let navigate = () => {}

    function sessionLabel(id) {
      const short = String(id ?? '').replace(/^session-/, '').slice(0, 8)
      return short === '' ? '' : text(`Session ${short}`, `会话 ${short}`)
    }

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

    async function post(path, body) {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      })
      if (!response.ok) {
        let detail = response.statusText
        try {
          detail = (await response.json())?.error ?? detail
        } catch {
          /* keep the status text */
        }
        throw new Error(detail)
      }
    }

    const dotState = (entries) => {
      if (entries.some((entry) => entry.state === 'failed')) return 'error'
      if (entries.some((entry) => entry.state === 'pending' || entry.state === 'applied')) return 'warn'
      return null
    }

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
      headRow: { display: 'flex', alignItems: 'baseline', gap: '12px', margin: '0 0 4px' },
      head: { fontSize: '16px', fontWeight: '600', margin: 0 },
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
      actions: { display: 'flex', gap: '8px', flex: '0 0 auto' },
      button: {
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        borderRadius: '8px',
        padding: '4px 10px',
        fontSize: '12px',
        cursor: 'pointer',
      },
      primary: {
        border: '1px solid var(--dsw-alias-brand-primary)',
        background: 'var(--dsw-alias-brand-primary)',
        color: 'var(--dsw-alias-label-primary-inverted)',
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
        color ? h('span', { style: styles.dot(color), 'aria-label': text('Queue has work', '队列有待办') }) : null,
      )
    }

    function QueueRow({ entry, onChanged }) {
      const [busy, setBusy] = React.useState(false)

      const act = async (path) => {
        setBusy(true)
        try {
          await post(path, { id: entry.id })
          onChanged?.()
        } catch {
          /* the poll shows the truth */
        } finally {
          setBusy(false)
        }
      }

      const problems = entry.verification?.problems ?? []
      const label = entry.name
        ? `${entry.name}${entry.version ? `@${entry.version}` : ''}`
        : entry.target ?? 'install'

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
          entry.state === 'pending'
            ? h('div', { style: styles.meta, children: text('Not applied yet', '尚未应用') })
            : entry.state === 'applied'
              ? h('div', { style: styles.meta, children: text('Applied — restart DSH to finish', '已应用 — 重启 DSH 完成') })
              : h('div', { style: styles.meta, children: text('Verification failed', '校验失败') }),
          entry.reason ? h('div', { style: styles.meta, children: entry.reason }) : null,
          entry.actor?.session
            ? h(
                'button',
                { type: 'button', style: styles.session, onClick: () => navigate(entry.actor.session) },
                sessionLabel(entry.actor.session),
              )
            : null,
          entry.state === 'failed' && problems.length > 0
            ? h('div', { style: styles.problems, children: problems.map((problem) => problem.message).join('; ') })
            : null,
        ),
        entry.state === 'pending'
          ? h(
              'div',
              { style: styles.actions },
              h(
                'button',
                { type: 'button', style: styles.primary, disabled: busy, onClick: () => act('safe-install/apply') },
                text('Apply', '应用'),
              ),
              h(
                'button',
                { type: 'button', style: styles.button, disabled: busy, onClick: () => act('safe-install/drop') },
                text('Drop', '放弃'),
              ),
            )
          : null,
      )
    }

    function Panel() {
      const [entries, reload] = useEntries()
      const pending = entries.filter((entry) => entry.state === 'pending')

      if (entries.length === 0) {
        return h('div', { style: styles.empty }, text('No pending installs.', '没有待安装项。'))
      }

      return h(
        'div',
        { style: styles.panel },
        h(
          'div',
          { style: styles.headRow },
          h('h2', { style: styles.head }, text('Pending installs', '待安装')),
          pending.length > 1
            ? h(
                'button',
                {
                  type: 'button',
                  style: styles.primary,
                  onClick: async () => {
                    await post('safe-install/apply', {})
                    reload()
                  },
                },
                text(`Apply all ${pending.length}`, '应用全部'),
              )
            : null,
        ),
        h(
          'p',
          { style: styles.subhead },
          text(
            'Nothing below touches the profile until you apply it. Dropping is only possible while an install is pending.',
            '在你点击应用之前，下面的项目不会改动 profile。只有待安装的项目可以放弃。',
          ),
        ),
        h(
          'ul',
          { style: styles.list },
          entries.map((entry) => h(QueueRow, { key: entry.id, entry, onChanged: reload })),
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
