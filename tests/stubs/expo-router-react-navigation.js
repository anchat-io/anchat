/**
 * expo-router's react-navigation entry for Node. Its real module loads image assets at
 * require time, which Jest cannot parse. The app reads only the route context from it
 * (useGuardedRouter, for the screen that pushes); here that context holds no route, as it
 * does outside a screen, and a spec about a screen's own push provides one.
 */
const React = require("react");

module.exports = {
  __esModule: true,
  NavigationRouteContext: React.createContext(undefined),
};
