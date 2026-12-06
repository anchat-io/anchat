/**
 * Strip the host out of a TURN/STUN URL, keeping the parts that diagnose.
 *
 * A call log needs to say WHICH rung failed — the UDP one, the TCP one, the
 * stealth `:443` one — and that is carried entirely by the scheme, the port and
 * the transport. The host is the only part that identifies a server, and it is
 * the only part a log has no reason to hold.
 *
 * `turns:relay.example.net:443?transport=tcp` -> `turns:…:443?transport=tcp`
 *
 * Deliberately not a URL parse: these strings come from the gateway and a
 * malformed one must degrade to "unparseable", never fall through with the host
 * still attached.
 */
export function redactTurnUrl(url: unknown): string {
  if (typeof url !== "string" || url.length === 0) return "";
  const scheme = url.indexOf(":");
  if (scheme <= 0) return "turn:…";

  const rest = url.slice(scheme + 1);
  // Everything after the host: `:port`, then any `?transport=…`.
  const query = rest.indexOf("?");
  const hostAndPort = query === -1 ? rest : rest.slice(0, query);
  const suffix = query === -1 ? "" : rest.slice(query);

  const port = hostAndPort.lastIndexOf(":");
  const portPart = port === -1 ? "" : hostAndPort.slice(port);

  return `${url.slice(0, scheme)}:…${portPart}${suffix}`;
}

/** The array form, for the places that carry a whole rung list. */
export function redactTurnUrls(urls: readonly unknown[]): string[] {
  return urls.map(redactTurnUrl);
}
