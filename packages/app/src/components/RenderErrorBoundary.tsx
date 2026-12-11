import { Component, type ErrorInfo, type ReactNode } from "react";
import { reportRuntimeError } from "../data/runtime-diagnostics";

export interface RenderFallbackProps {
  reset(): void;
}

export interface ErrorBoundaryProps {
  children: ReactNode;
  resetKey: unknown;
  renderFallback(props: RenderFallbackProps): ReactNode;
}

interface ErrorBoundaryState {
  failed: boolean;
  resetKey: unknown;
}

export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = {
    failed: false,
    resetKey: this.props.resetKey,
  };

  static getDerivedStateFromError(): Partial<ErrorBoundaryState> {
    return { failed: true };
  }

  static getDerivedStateFromProps(
    props: ErrorBoundaryProps,
    state: ErrorBoundaryState,
  ): Partial<ErrorBoundaryState> | null {
    if (Object.is(props.resetKey, state.resetKey)) return null;
    return { failed: false, resetKey: props.resetKey };
  }

  componentDidCatch(error: Error, _info: ErrorInfo): void {
    reportRuntimeError(error);
  }

  private readonly reset = (): void => {
    this.setState({ failed: false });
  };

  render(): ReactNode {
    if (this.state.failed) {
      return this.props.renderFallback({ reset: this.reset });
    }
    return this.props.children;
  }
}

export { ErrorBoundary as RenderErrorBoundary };
export default ErrorBoundary;
