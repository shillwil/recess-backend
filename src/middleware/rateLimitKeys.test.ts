import express from 'express';
import http from 'http';
import { AddressInfo } from 'net';
import rateLimit from 'express-rate-limit';
import { getTrustProxyHops, ipKey, userOrIpKey } from './rateLimitKeys';

jest.mock('../config', () => ({ config: { env: 'staging' } }));

describe('getTrustProxyHops', () => {
  it('defaults to exactly one hop (Railway)', () => {
    expect(getTrustProxyHops(undefined)).toBe(1);
    expect(getTrustProxyHops('')).toBe(1);
  });
  it('accepts an explicit hop count, including 0', () => {
    expect(getTrustProxyHops('0')).toBe(0);
    expect(getTrustProxyHops('2')).toBe(2);
  });
  it('falls back to 1 for junk or out-of-range values, never to "trust all"', () => {
    expect(getTrustProxyHops('true')).toBe(1);
    expect(getTrustProxyHops('-1')).toBe(1);
    expect(getTrustProxyHops('99')).toBe(1);
  });
});

describe('key generators', () => {
  it('ipKey buckets by IP', () => {
    expect(ipKey({ ip: '203.0.113.7' } as never)).toBe('ip:203.0.113.7');
  });
  it('ipKey collapses IPv6 addresses in the same /56', () => {
    const a = ipKey({ ip: '2001:db8:abcd:12::1' } as never);
    const b = ipKey({ ip: '2001:db8:abcd:12:ffff::2' } as never);
    expect(a).toBe(b);
  });
  it('userOrIpKey prefers the authenticated uid', () => {
    expect(userOrIpKey({ ip: '203.0.113.7', user: { uid: 'abc' } } as never)).toBe('uid:abc');
  });
  it('userOrIpKey falls back to IP when unauthenticated', () => {
    expect(userOrIpKey({ ip: '203.0.113.7' } as never)).toBe('ip:203.0.113.7');
  });
  it('different users behind the same IP get different buckets', () => {
    const a = userOrIpKey({ ip: '10.0.0.1', user: { uid: 'a' } } as never);
    const b = userOrIpKey({ ip: '10.0.0.1', user: { uid: 'b' } } as never);
    expect(a).not.toBe(b);
  });
});

describe('limiter behind a proxy', () => {
  async function run(trustHops: number) {
    const app = express();
    app.set('trust proxy', trustHops);
    app.use(rateLimit({ windowMs: 60_000, limit: 2, keyGenerator: ipKey, validate: false }));
    app.get('/', (_req, res) => res.send('ok'));
    const server = await new Promise<http.Server>((r) => { const s = app.listen(0, () => r(s)); });
    const port = (server.address() as AddressInfo).port;
    const hit = (xff: string) =>
      new Promise<number>((resolve, reject) => {
        http.get({ port, path: '/', headers: { 'X-Forwarded-For': xff } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }).on('error', reject);
      });
    return { server, hit };
  }

  it('with trust proxy 1, distinct clients get distinct buckets', async () => {
    const { server, hit } = await run(1);
    try {
      expect(await hit('198.51.100.1')).toBe(200);
      expect(await hit('198.51.100.1')).toBe(200);
      expect(await hit('198.51.100.1')).toBe(429);
      expect(await hit('198.51.100.2')).toBe(200); // a different user is unaffected
    } finally { server.close(); }
  });

  it('with trust proxy 1, a client-supplied leading X-Forwarded-For entry cannot dodge the limit', async () => {
    const { server, hit } = await run(1);
    try {
      // The proxy appends the real peer on the right; the spoofed left entries are ignored.
      // Simulated here by a constant right-most entry.
      expect(await hit('1.1.1.1, 198.51.100.9')).toBe(200);
      expect(await hit('2.2.2.2, 198.51.100.9')).toBe(200);
      expect(await hit('3.3.3.3, 198.51.100.9')).toBe(429);
    } finally { server.close(); }
  });

  it('without trust proxy, every client collapses into one bucket (the bug)', async () => {
    const { server, hit } = await run(0);
    try {
      expect(await hit('198.51.100.1')).toBe(200);
      expect(await hit('198.51.100.2')).toBe(200);
      expect(await hit('198.51.100.3')).toBe(429);
    } finally { server.close(); }
  });
});
