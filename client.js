/**
 * dsh-safe-plugin-manager — client half.
 *
 * A slim card above the composer while an install is waiting for a restart.
 * It reads the host's `/safe-install/status` route and offers the one recovery
 * action that works while DSH runs: roll back (the files are restored, then the
 * card asks for a restart).
 */

window.__ModuleLoader__.load({
  id: 'dsh-safe-plugin-manager',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const zh = () => (navigator.language || '').toLowerCase().startsWith('zh')

    const text = (en, cn) => (zh() ? cn : en)

    const styles = {
      card: {
        display: 'flex',
        alignItems: 'center',
        gap: '10px',
        margin: '0 0 8px',
        padding: '8px 12px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '10px',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '12px',
        lineHeight: '18px',
      },
      dot: {
        width: '8px',
        height: '8px',
        borderRadius: '50%',
        background: 'var(--dsw-alias-state-warn-primary)',
        flex: '0 0 auto',
      },
      body: { flex: '1 1 auto', minWidth: '0' },
      title: { fontWeight: '600' },
      detail: { color: 'var(--dsw-alias-label-secondary)' },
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
    }

    function PendingCard() {
      const [pending, setPending] = React.useState(null)
      const [busy, setBusy] = React.useState(false)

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
        const timer = setInterval(load, 20_000)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [])

      const rollBack = async () => {
        setBusy(true)
        try {
          await fetch('safe-install/rollback', { method: 'POST' })
          setPending(null)
        } catch {
          /* leave the card; the next poll retries the truth */
        } finally {
          setBusy(false)
        }
      }

      if (!pending || pending.state !== 'restart-required') return null

      const label = `${pending.name ?? 'plugin'}${pending.version ? `@${pending.version}` : ''}`
      return h(
        'div',
        { style: styles.card, role: 'status' },
        h('span', { style: styles.dot, 'aria-hidden': true }),
        h(
          'div',
          { style: styles.body },
          h('div', { style: styles.title }, text('Restart DSH to finish the install', '重启 DSH 完成安装')),
          h(
            'div',
            { style: styles.detail },
            text(
              `${label} is installed and activates on the next start.`,
              `${label} 已安装，将在下次启动时生效。`,
            ),
          ),
        ),
        h(
          'button',
          {
            type: 'button',
            style: styles.button,
            disabled: busy,
            onClick: rollBack,
            title: text('Restore the files from before this install', '恢复到安装前的文件'),
          },
          text('Roll back', '回滚'),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            { name: 'conversation.composer.dock', id: 'safe-install-pending', order: 20 },
            PendingCard,
          ),
        )
      },
    }
  },
})
