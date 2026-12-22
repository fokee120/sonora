import React from 'react';

/**
 * Last-resort render guard. Sonora had no error boundary at all, so any
 * single render throw (e.g. one malformed synced record) unmounted the
 * whole app into a blank screen. Boundaries keep the failure local:
 * `fallback="silent"` for connected-only extras, otherwise a readable
 * error with a reload button the user can screenshot.
 */
type Props = { children: React.ReactNode; fallback?: 'silent' | 'screen'; label?: string };
type State = { error: Error | null };

// No @types/react in this repo, so props/state are declared explicitly.
export class ErrorBoundary extends React.Component<Props, State> {
  declare props: Props;
  state: State = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    console.error('Sonora render error' + (this.props.label ? ' (' + this.props.label + ')' : '') + ':', error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (this.props.fallback === 'silent') return null;
    const detail = error.stack ? error.stack.split('\n').slice(0, 6).join('\n') : error.message;
    return (
      <div style={{
        minHeight: '100dvh', boxSizing: 'border-box', padding: '48px 24px', background: '#101312',
        color: '#f1f5f2', font: '14px/1.5 -apple-system, system-ui, sans-serif',
        whiteSpace: 'pre-wrap', wordBreak: 'break-word',
      }}>
        <p>Sonora hit a display error. Your library is saved on this device.</p>
        <p>{detail}</p>
        <button
          type="button"
          onClick={() => location.reload()}
          style={{
            padding: '10px 18px', borderRadius: 999, border: 'none', background: '#1ed760',
            color: '#000', fontWeight: 700, fontSize: 15,
          }}
        >
          Reload Sonora
        </button>
        <p>Screenshot this and send it to Iris if it keeps happening.</p>
      </div>
    );
  }
}
