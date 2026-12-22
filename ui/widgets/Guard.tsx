// One card of a list that cannot be drawn is left out, and the rest of the list stays. Without it, one post nobody
// expected took the whole page down for everyone who saw it (until 0.38.1). Around every item that other people made:
// Feed and Collection put it there by themselves; a list of an app's own does it with <Guard>.
import { Component, type ErrorInfo, type ReactNode } from 'react';

export class Guard extends Component<{ children: ReactNode; of?: unknown }, { failed: boolean; of?: unknown }> {
  state = { failed: false, of: this.props.of };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  /** `of`: what is drawn. A new version of it is tried again. */
  static getDerivedStateFromProps(props: { of?: unknown }, state: { failed: boolean; of?: unknown }) {
    return props.of !== state.of ? { failed: false, of: props.of } : null;
  }
  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error('An item could not be drawn', error, info.componentStack);
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}
