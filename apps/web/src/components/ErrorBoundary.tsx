import { Component, type ErrorInfo, type ReactNode } from 'react';

interface State {
  failed: boolean;
}

/**
 * Last line of defence (D9): a rendering error shows a recoverable message instead of unmounting
 * the whole app to a blank page. Responses are validated before they reach components, so this
 * should only ever catch programming errors.
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  override state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Nothing is sent anywhere; the details stay in the browser console.
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="state error" role="alert">
        <strong>This page could not be displayed.</strong>
        <span>Your data is unchanged. Reload to try again.</span>
        <button type="button" className="button secondary" onClick={() => window.location.reload()}>
          Reload
        </button>
      </div>
    );
  }
}
