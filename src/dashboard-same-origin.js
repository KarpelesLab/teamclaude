// Exact Origin fallback for browsers/proxies that omit Sec-Fetch-Site.
//
// Origin matching Host alone is not enough: a DNS-rebound page owns both of
// those names. The authority must also name a loopback/configured listener or
// the socket's actual local address. Forwarded headers are deliberately not
// consulted, and the scheme must match the socket TeamClaude received.

/** @param {string} hostname */
function normalizeHostname(hostname) {
  let name = hostname.toLowerCase();
  if (name.startsWith('[') && name.endsWith(']')) name = name.slice(1, -1);
  return name.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');
}

/** @param {URL} url */
function effectivePort(url) {
  return Number(url.port || (url.protocol === 'https:' ? 443 : 80));
}

/** @param {URL} url */
function plainAuthority(url) {
  return !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
}

/**
 * Whether Origin exactly matches the request authority and that authority is
 * verified to name this listener. The callback adds the server's loopback and
 * configured-bind matching; the socket check also covers a LAN address selected
 * by a wildcard bind.
 *
 * @param {{ headers: Record<string, any>, socket?: { encrypted?: boolean, localAddress?: string, localPort?: number } }} req
 * @param {(authority: string) => boolean} isTrustedAuthority
 */
export function hasExactRequestOrigin(req, isTrustedAuthority) {
  const origin = req?.headers?.origin;
  const authority = req?.headers?.host ?? req?.headers?.[':authority'];
  if (typeof origin !== 'string' || typeof authority !== 'string' || !authority.trim()) return false;

  let parsed;
  let requestAuthority;
  const expectedProtocol = req.socket?.encrypted ? 'https:' : 'http:';
  try {
    parsed = new URL(origin);
    requestAuthority = new URL(`${expectedProtocol}//${authority.trim()}`);
  } catch {
    return false;
  }

  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.protocol !== expectedProtocol
    || !plainAuthority(parsed) || !plainAuthority(requestAuthority)
    || parsed.origin !== requestAuthority.origin) return false;

  // A browser derives this port from the same URL as Host, so checking the
  // socket's listener costs nothing and prevents an authority from naming a
  // different local service. Unit-test request doubles may omit localPort.
  if (req.socket?.localPort != null && effectivePort(requestAuthority) !== req.socket.localPort) return false;

  const socketAddress = req.socket?.localAddress;
  const namesSocket = typeof socketAddress === 'string'
    && normalizeHostname(requestAuthority.hostname) === normalizeHostname(socketAddress);
  return namesSocket || isTrustedAuthority(authority.trim());
}
