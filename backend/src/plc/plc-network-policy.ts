import { BadRequestException } from '@nestjs/common';
import { lookup } from 'dns/promises';
import * as net from 'net';
import { appMode } from '../auth/security-config';

/**
 * Network policy for outbound PLC connections.
 * Same philosophy as OPC_ALLOWED_ENDPOINTS: an administrator can never make the server connect
 * to an arbitrary address. Real connections are only allowed to hosts listed in PLC_ALLOWED_HOSTS
 * (hostnames, IPs or IPv4 CIDR ranges). Loopback, link-local (incl. cloud metadata), unspecified
 * and multicast addresses are refused unless they are listed explicitly.
 */

const v4ToInt = (ip: string): number => ip.split('.').reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;

function inCidr(ip: string, cidr: string): boolean {
  const [base, bitsStr] = cidr.split('/');
  if (net.isIPv4(ip) && net.isIPv4(base)) {
    const bits = bitsStr === undefined ? 32 : Number(bitsStr);
    if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (v4ToInt(ip) & mask) === (v4ToInt(base) & mask);
  }
  return ip.toLowerCase() === base.toLowerCase();
}

export function isRestrictedAddress(ip: string): boolean {
  let a = ip.toLowerCase();
  if (a.startsWith('::ffff:') && net.isIPv4(a.slice(7))) a = a.slice(7);
  if (net.isIPv4(a)) {
    return inCidr(a, '127.0.0.0/8') || inCidr(a, '169.254.0.0/16') || inCidr(a, '0.0.0.0/8') || inCidr(a, '224.0.0.0/4') || inCidr(a, '240.0.0.0/4');
  }
  return a === '::1' || a === '::' || a.startsWith('fe8') || a.startsWith('fe9') || a.startsWith('fea') || a.startsWith('feb') || a.startsWith('ff');
}

export function allowedEntries(): string[] {
  return (process.env.PLC_ALLOWED_HOSTS || '').split(',').map((x) => x.trim()).filter(Boolean);
}
export function physicalConnectionsEnabled(): boolean {
  return appMode !== 'demo' && allowedEntries().length > 0;
}

const HOSTNAME = /^(?=.{1,253}$)([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

export function validateHostSyntax(host: string) {
  if (typeof host !== 'string' || !host.trim()) throw new BadRequestException('A host name or IP address is required');
  const h = host.trim();
  if (!net.isIP(h) && !HOSTNAME.test(h)) throw new BadRequestException('Host must be a valid host name or IP address');
  return h;
}

/** Throws a readable error unless the host may be connected to. Returns the validated addresses to connect to. */
export async function assertHostAllowed(host: string, port: number): Promise<string[]> {
  if (appMode === 'demo') throw new BadRequestException('Physical connections are disabled in demo mode. Use SIMULATION mode.');
  const h = validateHostSyntax(host);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new BadRequestException('Port must be between 1 and 65535');
  const entries = allowedEntries();
  if (!entries.length) throw new BadRequestException('No PLC hosts are allowed in this deployment. A system administrator must set PLC_ALLOWED_HOSTS (use SIMULATION mode meanwhile).');

  let addresses: string[];
  try {
    addresses = net.isIP(h) ? [h] : (await lookup(h, { all: true })).map((r) => r.address);
  } catch {
    throw new BadRequestException(`Host "${h}" could not be resolved`);
  }
  if (!addresses.length) throw new BadRequestException(`Host "${h}" could not be resolved`);

  const hostListed = entries.some((e) => e.toLowerCase() === h.toLowerCase());
  const ipListed = (addr: string) => entries.some((e) => inCidr(addr, e));
  for (const addr of addresses) {
    if (!hostListed && !ipListed(addr)) throw new BadRequestException(`Address ${h} is not in this deployment's allowed PLC hosts (PLC_ALLOWED_HOSTS)`);
    if (isRestrictedAddress(addr) && !hostListed && !entries.some((e) => e === addr || (e.includes('/') && inCidr(addr, e)))) {
      throw new BadRequestException(`Address ${addr} is in a restricted range and is not explicitly allowed`);
    }
  }
  return addresses;
}
