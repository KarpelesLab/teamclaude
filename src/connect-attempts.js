// How long one address of a multi-address host may take to connect.
//
// Node dials the addresses a name resolves to one after another
// (happy eyeballs), and gives each one except the last a fixed time before it
// abandons that attempt: 250 ms up to Node 24, 500 ms on Node 26. When the last
// address works, giving up early costs nothing. When it does not, the whole
// connect fails. That is the case on a host that is given AAAA records but has
// no IPv6 route to the internet, such as one whose only IPv6 addresses are
// private ones from a VPN. The only usable address is IPv4, and it gets 250 ms:
//
//   connect ETIMEDOUT <ipv4>:443; connect EHOSTUNREACH <ipv6>:443
//
// Two things use that time up while the network is fine. One is a link whose
// round trip is longer. The other is this process not being scheduled: timers
// run before socket events, so after a stall longer than the limit Node drops
// an attempt that had already connected.
//
// The limit is process-wide, so it covers every dial that does not set its own:
// upstream requests, CONNECT tunnels, the Remote Control relay, token refreshes.

import net from 'node:net';
import { envVar } from './brand.js';

// Higher is not free: on a host whose first address silently drops packets,
// every new connection waits this long before the next address is tried.
export const DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS = 2_500;

/**
 * Apply the limit to this process and return the one in effect. A value the
 * operator set is used as given; the default only ever raises Node's own.
 * @param {string} [value]
 * @returns {number}
 */
export function applyConnectAttemptTimeout(value = envVar('CONNECT_ATTEMPT_TIMEOUT_MS')) {
  const asked = Number(value);
  // The setter throws past a 32-bit int.
  const valid = Number.isInteger(asked) && asked > 0 && asked <= 0x7fffffff;
  net.setDefaultAutoSelectFamilyAttemptTimeout(valid
    ? asked
    : Math.max(net.getDefaultAutoSelectFamilyAttemptTimeout(), DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS));
  return net.getDefaultAutoSelectFamilyAttemptTimeout();
}
