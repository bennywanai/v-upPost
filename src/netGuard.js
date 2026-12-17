import dns from 'node:dns/promises';
import net from 'node:net';
import { HttpError } from './errors.js';

// Loopback, private, link-local (incl. cloud metadata), CGNAT, benchmarking, multicast, reserved.
const blocked = new net.BlockList();
for (const [addr, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
]) blocked.addSubnet(addr, prefix, 'ipv4');
for (const [addr, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) {
  blocked.addSubnet(addr, prefix, 'ipv6');
}

export function isPrivateAddress(ip) {
  const v4mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  if (v4mapped) return blocked.check(v4mapped, 'ipv4');
  return blocked.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');
}

/**
 * Rejects URLs whose host resolves to a non-public address, so callers cannot make
 * this server fetch internal services (SSRF) via media URLs or webhooks.
 * Checked when the URL is accepted; DNS rebinding afterwards is not covered.
 */
export async function assertPublicUrl(url, label = 'url') {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  let addrs;
  if (net.isIP(host)) addrs = [host];
  else {
    try {
      addrs = (await dns.lookup(host, { all: true })).map((a) => a.address);
    } catch {
      throw new HttpError(400, `${label}: cannot resolve host "${host}"`);
    }
  }
  if (addrs.some(isPrivateAddress)) {
    throw new HttpError(400, `${label}: "${host}" points to a private or local network address`);
  }
}
