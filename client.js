/**
 * dsh-safe-plugin-manager — client half.
 *
 * A left-sidebar entry with a status dot and a panel. The dot appears while an
 * install is waiting for a restart; the panel shows what is pending and offers
 * the one recovery action that works while DSH runs: roll back.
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

    function usePending() {
      const [pending, setPending] = React.useState(null)
      React.useEffect(() => {
        let alive = true
        const load = async () => {
          try {
            const response = await fetch('safe-install/status', { headers: { accept: 'application/json' } })
            if (!response.ok) return
            const body = await response.json()
            if (alive) setPending(body?.pending ?? null)
          } catch {
            /* the host may be restarting; keep the last state */
          }
        }
        void load()
        const timer = setInterval(load, POLL_MS)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [])
      return pending
    }

    const waiting = (pending) => pending?.state === 'restart-required'

    const styles = {
      glyph: { position: 'relative', display: 'inline-flex', lineHeight: 0 },
      dot: {
        position: 'absolute',
        top: '-1px',
        right: '-2px',
        width: '6px',
        height: '6px',
        borderRadius: '50%',
        background: 'var(--dsw-alias-state-warn-primary)',
      },
      panel: {
        padding: '28px 32px',
        maxWidth: '720px',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px',
        lineHeight: '20px',
      },
      title: { fontSize: '16px', fontWeight: '600', margin: '0 0 6px' },
      detail: { color: 'var(--dsw-alias-label-secondary)', margin: '0 0 18px' },
      empty: { color: 'var(--dsw-alias-label-secondary)', padding: '28px 32px', fontSize: '13px' },
      button: {
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        borderRadius: '8px',
        padding: '6px 12px',
        fontSize: '13px',
        cursor: 'pointer',
      },
    }

    function Glyph(props) {
      const pending = usePending()
      const size = props?.size ?? 16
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
        waiting(pending) ? h('span', { style: styles.dot, 'aria-label': text('Restart pending', '待重启') }) : null,
      )
    }

    function Panel() {
      const pending = usePending()
      const [busy, setBusy] = React.useState(false)

      const rollBack = async () => {
        setBusy(true)
        try {
          await fetch('safe-install/rollback', { method: 'POST' })
        } catch {
          /* the poll will show the truth */
        } finally {
          setBusy(false)
        }
      }

      if (!waiting(pending)) {
        return h('div', { style: styles.empty }, text('No installs waiting for a restart.', '没有等待重启的安装。'))
      }

      const label = `${pending.name ?? 'plugin'}${pending.version ? `@${pending.version}` : ''}`
      return h(
        'div',
        { style: styles.panel },
        h('h2', { style: styles.title }, text('Restart DSH to finish the install', '重启 DSH 完成安装')),
        h(
          'p',
          { style: styles.detail },
          text(
            `${label} is installed. It activates on the next start; this dot and panel clear once startup verification passes.`,
            `${label} 已安装，将在下次启动时生效。启动校验通过后，圆点与本面板会消失。`,
          ),
        ),
        h(
          'button',
          { type: 'button', style: styles.button, disabled: busy, onClick: rollBack },
          text('Roll back', '回滚'),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: SLOT_ID,
              order: 87,
              label: () => text('Safe installs', '安全安装'),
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
