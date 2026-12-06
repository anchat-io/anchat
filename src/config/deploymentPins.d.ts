/**
 * `@deployment/<name>`: a pinned-key file of the deployment's config overlay
 * (`ANCHAT_CONFIG_DIR`, default `./config.local/keys/<name>.json`), which Metro
 * resolves where the bundle is made (`scripts/deployment-config.cjs`,
 * `deploymentResolveRequest`). The repository holds none: the pins name a
 * deployment. TypeScript sees only this declaration, as `unknown`: each reader
 * parses its file and refuses anything that is not a pin list, by name.
 */
declare module "@deployment/directoryKeys" {
  const pins: unknown;
  export default pins;
}
declare module "@deployment/glogKeys" {
  const pins: unknown;
  export default pins;
}
declare module "@deployment/glogReceiptKeys" {
  const pins: unknown;
  export default pins;
}
declare module "@deployment/introKeys" {
  const pins: unknown;
  export default pins;
}
declare module "@deployment/tierKeys" {
  const pins: unknown;
  export default pins;
}
declare module "@deployment/reportKeys" {
  const pins: unknown;
  export default pins;
}
/** The deployment's Orama networks and each variant's (`networks.json`, src/shared/oramaNetwork.ts). */
declare module "@deployment/networks" {
  const table: unknown;
  export default table;
}
