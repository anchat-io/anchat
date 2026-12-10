/**
 * The call's Screenshot Block guard on its own: a guard that fails to load or to render is
 * said in the log and draws nothing, and the call overlay beside it (every incoming call) goes
 * on. A failed guard publishes no decision; Android's in-app ring then opens at its bound
 * (`RING_BLOCK_WAIT_MS`), never hidden by it.
 */

import { Component, type ReactNode } from "react";
import { logger } from "@/infrastructure/logger";

interface Props {
  children: ReactNode;
}

interface State {
  failed: boolean;
}

export class CallScreenshotGuardBoundary extends Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: unknown): void {
    logger.error("call.screenshot_guard_failed", {
      error: error instanceof Error ? error.name : "unknown",
    });
  }

  render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}
