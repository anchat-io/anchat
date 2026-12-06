/**
 * Every listener a piece of wiring attaches, so the wiring can be taken off as
 * one.
 *
 * GlobalCallOverlay wires the CallManager and the native call surface when the
 * account serves. A manager used to be new on every run (the old one's cleanup
 * removed its listeners); the manager of an account is now reused, so a second
 * run would wire everything a second time: duplicate navigation, state writes
 * and alerts. The wiring goes through a scope, and the next wiring disposes the
 * previous scope first.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Listener = (...args: any[]) => void;

interface Emitter {
  on(event: string, callback: Listener): unknown;
  off(event: string, callback: Listener): unknown;
}

export class ListenerScope {
  private undo: Array<() => void> = [];

  /** Attach `handler` to `target` for `event`; `dispose()` takes it off. */
  on(target: Emitter, event: string, handler: Listener): void {
    target.on(event, handler);
    this.undo.push(() => target.off(event, handler));
  }

  /** Take off everything attached through this scope. Safe to call twice. */
  dispose(): void {
    const undo = this.undo;
    this.undo = [];
    for (const off of undo.reverse()) off();
  }
}

/**
 * The one live wiring of an owner. `begin()` disposes the previous scope and
 * hands out the new one, so wiring twice leaves exactly one set of listeners.
 * Once the owner is gone (`dispose()`), nothing can attach: an init that was
 * still running when the owner unmounted finds `isDisposed()` and stops. A
 * mounted owner calls `arm()`.
 */
export class WiringSlot {
  private current: ListenerScope | null = null;
  private disposed = false;

  begin(): ListenerScope {
    if (this.disposed) throw new Error("WiringSlot is disposed: its owner is gone");
    this.current?.dispose();
    this.current = new ListenerScope();
    return this.current;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  /** The owner is mounted (again): wiring may attach. */
  arm(): void {
    this.disposed = false;
  }

  dispose(): void {
    this.disposed = true;
    this.current?.dispose();
    this.current = null;
  }
}
