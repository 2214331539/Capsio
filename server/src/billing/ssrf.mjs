// Outbound URL and IP guard for model channels. Keeps production channels on
// HTTPS public hosts and blocks loopback, private, link-local (IMDS), and
// DNS-rebound targets before any request is sent.

import dns from 'node:dns/promises';
import net from 'node:net';
import { fail } from '../http.mjs';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'instance-data',
]);
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa'];

function normalizeHost(hostname) {
  let host = String(hostname ?? '')
    .trim()
    .toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const zone = host.indexOf('%');
  if (zone !== -1) host = host.slice(0, zone);
  while (host.endsWith('.')) host = host.slice(0, -1);
  return host;
}

function parseIpv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function isBlockedIpv4Octets([a, b, c]) {
  if (a === 0) return true; // 0.0.0.0/8 (unspecified / local host on Linux)
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / cloud internal)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud IMDS)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmark/private)
  if (a >= 224) return true; // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved, broadcast
  return false;
}

function parseIpv6Groups(raw) {
  const ip = normalizeHost(raw);
  if (!ip) return null;
  let head = ip;
  let embedded = null;
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    embedded = parseIpv4(ip.slice(lastColon + 1));
    if (!embedded) return null;
    head = ip.slice(0, lastColon);
  }
  const halves = head.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part) => {
    if (!part) return [];
    const items = part.split(':');
    const out = [];
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/.test(item)) return null;
      out.push(Number.parseInt(item, 16));
    }
    return out;
  };
  const left = parsePart(halves[0]);
  const right = halves.length === 2 ? parsePart(halves[1]) : [];
  if (!left || !right) return null;
  const tail = embedded ? [(embedded[0] << 8) | embedded[1], (embedded[2] << 8) | embedded[3]] : [];
  const total = left.length + right.length + tail.length;
  if (halves.length === 1) {
    if (total !== 8) return null;
    return [...left, ...tail];
  }
  if (total >= 8) return null;
  return [...left, ...Array(8 - total).fill(0), ...right, ...tail];
}

function ipv4FromGroups(hi, lo) {
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

/** True when `ip` is loopback, private, link-local (IMDS), multicast, or otherwise non-public. */
export function isBlockedIp(raw) {
  const ip = normalizeHost(raw);
  const family = net.isIP(ip);
  if (family === 4) {
    const octets = parseIpv4(ip);
    return !octets || isBlockedIpv4Octets(octets);
  }
  if (family === 6) {
    const g = parseIpv6Groups(ip);
    if (!g) return true;
    const allZero = (start, end) => g.slice(start, end).every((v) => v === 0);
    if (allZero(0, 8)) return true; // :: unspecified
    if (allZero(0, 7) && g[7] === 1) return true; // ::1 loopback
    if (allZero(0, 5) && g[5] === 0xffff) return isBlockedIpv4Octets(ipv4FromGroups(g[6], g[7])); // ::ffff:0:0/96
    if (allZero(0, 6)) return isBlockedIpv4Octets(ipv4FromGroups(g[6], g[7])); // ::0:0/96 IPv4-compatible
    if (allZero(0, 4) && g[4] === 0xffff && g[5] === 0)
      return isBlockedIpv4Octets(ipv4FromGroups(g[6], g[7])); // ::ffff:0:0:0/96 IPv4-translated
    if (g[0] === 0x0064 && g[1] === 0xff9b && allZero(2, 6))
      return isBlockedIpv4Octets(ipv4FromGroups(g[6], g[7])); // 64:ff9b::/96 NAT64
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true; // 64:ff9b:1::/48 local NAT64
    if (g[0] === 0x0100 && allZero(1, 4)) return true; // 100::/64 discard
    if (g[0] === 0x2001 && g[1] === 0x0000) return true; // 2001::/32 Teredo
    if (g[0] === 0x2002) return isBlockedIpv4Octets(ipv4FromGroups(g[1], g[2])); // 2002::/16 6to4
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
    if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return true;
}

export function isLoopbackHost(hostname) {
  const host = normalizeHost(hostname);
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1') return true;
  if (net.isIP(host) === 4) {
    const octets = parseIpv4(host);
    return !!octets && octets[0] === 127;
  }
  if (net.isIP(host) === 6) {
    const g = parseIpv6Groups(host);
    if (!g) return false;
    if (g.slice(0, 7).every((v) => v === 0) && g[7] === 1) return true;
    if (g.slice(0, 5).every((v) => v === 0) && g[5] === 0xffff)
      return ipv4FromGroups(g[6], g[7])[0] === 127;
  }
  return false;
}

function matchesAllowlist(host, allowlist) {
  return allowlist.some((pattern) => {
    const rule = normalizeHost(pattern);
    if (!rule) return false;
    return rule.startsWith('.') ? host.endsWith(rule) && host.length > rule.length : host === rule;
  });
}

/** Syntactic validation of a channel endpoint URL (no network I/O). */
export function validateChannelUrl(raw, config = {}) {
  let parsed;
  try {
    parsed = raw instanceof URL ? new URL(raw.href) : new URL(String(raw ?? ''));
  } catch {
    throw fail(400, '渠道地址格式无效。', 'channel_blocked');
  }
  if (parsed.username || parsed.password) {
    throw fail(400, '渠道地址不能包含用户名或密码。', 'channel_blocked');
  }
  const host = normalizeHost(parsed.hostname);
  if (!host) throw fail(400, '渠道地址格式无效。', 'channel_blocked');

  const allowLocal = !config?.production;
  const loopback = isLoopbackHost(host);

  if (parsed.protocol !== 'https:') {
    if (!(parsed.protocol === 'http:' && allowLocal && loopback)) {
      throw fail(400, '渠道地址必须使用 HTTPS。', 'channel_blocked');
    }
  }

  const allowlist = config?.officialModel?.allowedChannelHosts ?? [];
  if (allowlist.length > 0 && !matchesAllowlist(host, allowlist)) {
    throw fail(400, '渠道域名不在允许列表中。', 'channel_blocked');
  }

  if (allowLocal && loopback) return parsed;

  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw fail(400, '渠道地址不允许指向本机、内网或保留地址。', 'channel_blocked');
  }
  if (net.isIP(host) !== 0 && isBlockedIp(host)) {
    throw fail(400, '渠道地址不允许指向本机、内网或保留地址。', 'channel_blocked');
  }
  return parsed;
}

/**
 * Full SSRF check: validates the URL syntax and resolves DNS so domains that
 * point at loopback, VPC/private, or cloud metadata IPs are rejected.
 */
export async function assertSafeChannelTarget(raw, config = {}, lookup = dns.lookup) {
  const parsed = validateChannelUrl(raw, config);
  const host = normalizeHost(parsed.hostname);
  if (!config?.production && isLoopbackHost(host)) return parsed;
  if (net.isIP(host) !== 0) return parsed;

  let records;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw fail(400, '渠道域名无法解析。', 'channel_blocked');
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw fail(400, '渠道域名无法解析。', 'channel_blocked');
  }
  for (const record of records) {
    if (!record?.address || isBlockedIp(record.address)) {
      throw fail(400, '渠道地址不允许指向本机、内网或保留地址。', 'channel_blocked');
    }
  }
  return parsed;
}

/** Allowed response Content-Types for relayed LLM API endpoints (JSON or SSE). */
export function isAllowedUpstreamContentType(header) {
  const mediaType = String(header ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  return (
    mediaType === 'application/json' ||
    mediaType === 'text/event-stream' ||
    /^application\/[a-z0-9.+-]+\+json$/.test(mediaType)
  );
}
