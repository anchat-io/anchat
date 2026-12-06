/**
 * anchat-call-audio for Node. The real module is an iOS native module
 * that owns the call audio session; a spec needs the record of what JavaScript
 * asked of it (in order) and a way to play the native side's events back.
 *
 *   __calls          every call, in order: { name, args }
 *   __emitRoute(o)   the native route observer reporting `output`
 *   __emitDecision(e) the native route observer reporting one decision
 *   __emitError(e)   the native side reporting a failed session call
 *   __reset()        forget calls and listeners
 */
const calls = [];
const listeners = { routeChanged: new Set(), routeDecision: new Set(), audioError: new Set() };

const record = (name, ...args) => calls.push({ name, args });

module.exports = {
  __esModule: true,
  prepareCallAudio: isVideo => record("prepare", isVideo),
  releaseCallAudio: () => record("release"),
  setCallAudioRoute: route => record("setRoute", route),
  startCallRingback: () => record("startRingback"),
  stopCallRingback: () => record("stopRingback"),
  onCallRouteChanged: listener => {
    listeners.routeChanged.add(listener);
    return { remove: () => listeners.routeChanged.delete(listener) };
  },
  onCallRouteDecision: listener => {
    listeners.routeDecision.add(listener);
    return { remove: () => listeners.routeDecision.delete(listener) };
  },
  onCallAudioError: listener => {
    listeners.audioError.add(listener);
    return { remove: () => listeners.audioError.delete(listener) };
  },
  __calls: calls,
  __emitRoute: (output, reason = "test") =>
    [...listeners.routeChanged].forEach(l => l({ output, reason })),
  __emitDecision: e => [...listeners.routeDecision].forEach(l => l(e)),
  __emitError: e => [...listeners.audioError].forEach(l => l(e)),
  __listenerCount: () =>
    listeners.routeChanged.size + listeners.routeDecision.size + listeners.audioError.size,
  __reset: () => {
    calls.length = 0;
    listeners.routeChanged.clear();
    listeners.routeDecision.clear();
    listeners.audioError.clear();
  },
};
