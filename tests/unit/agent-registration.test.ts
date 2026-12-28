/** T-0514: ERC-8004 registration file + official logo assets. T-1142: route limiter. No DB. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import express from 'express';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { loadPlatformToolNames } from '../../scripts/count-mcp-tools';
import { errorHandlerMiddleware } from '../../src/middleware/error-handler.middleware';
import { agentsRouter } from '../../src/routes/agents.router';
import { autoRegisterAnonymous, registerAgent } from '../../src/services/agent.service';

jest.mock('../../src/services/agent.service', () => ({
  registerAgent: jest.fn(async () => ({ agent_id: 'a', api_key: 'k' })),
  autoRegisterAnonymous: jest.fn(async () => ({ agent_id: 'a', api_key: 'k', tier: 'free' })),
}));
jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const ROOT = join(__dirname, '../..');
const bytes = (p: string) => readFileSync(join(ROOT, p));
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const dims = (b: Buffer) => [b.readUInt32BE(16), b.readUInt32BE(20)];

describe('T-0514 agent-registration.json', () => {
  it('is valid registration-v1 JSON', async () => {
    const j = JSON.parse(bytes('static/.well-known/agent-registration.json').toString('utf8'));
    expect(j.type).toBe('https://eips.ethereum.org/EIPS/eip-8004#registration-v1');
    for (const k of ['name', 'description', 'image']) expect(typeof j[k]).toBe('string');
    expect(Array.isArray(j.services)).toBe(true);
    expect(j.services.length).toBeGreaterThan(0);
    expect(j.endpoints).toBeUndefined();
    const mcp = j.services.find((s: { name: string }) => s.name === 'MCP');
    expect(mcp.endpoint).toBe('https://apibase.pro/mcp');
    expect(mcp.version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(SUPPORTED_PROTOCOL_VERSIONS).toContain(mcp.version);
    expect(j.x402Support).toBe(true);
    expect(j.active).toBe(true);
    expect(j.registrations).toEqual([
      { agentId: 399542, agentRegistry: 'eip155:8453:0x8004a169fb4a3325136eb29fa0ceb6d2e539a432' },
    ]);
    expect(j.image).toBe('https://apibase.pro/brand/apibase-logo.png');
    // T-0909: 8004scan best-practices profile fields.
    const mcpJson = JSON.parse(bytes('static/.well-known/mcp.json').toString('utf8'));
    expect(mcp.mcpTools).toEqual(await loadPlatformToolNames());
    expect(mcp.mcpTools.length).toBe(mcpJson.platform_tools_count);
    expect(j.supportedTrust).toEqual(['reputation']);
    expect(typeof j.updatedAt).toBe('number');
    expect(Number.isInteger(j.updatedAt)).toBe(true);
    expect(j.updatedAt).toBeGreaterThanOrEqual(Date.parse('2026-11-18T00:00:00Z') / 1000);
    expect(j.updatedAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    expect(Object.keys(j).sort()).toEqual(
      [
        'type',
        'name',
        'description',
        'image',
        'services',
        'x402Support',
        'active',
        'supportedTrust',
        'updatedAt',
        'registrations',
      ].sort(),
    );
  });

  it('is served by the /.well-known/ block as application/json', () => {
    const conf = readFileSync(join(ROOT, 'nginx/nginx.conf'), 'utf8');
    expect(conf).toMatch(
      /location \/\.well-known\/ \{\s*root \/var\/www\/static;\s*add_header Content-Type application\/json;/,
    );
  });
});

describe('T-0514 logo assets', () => {
  const official = bytes('static/brand/apibase-logo.png');
  it('serves the official logo byte-for-byte at 1254x1254', () => {
    expect(dims(official)).toEqual([1254, 1254]);
    expect(sha(official)).toBe('72f2ebd2257fa1ac84a90d1c0e8a699a17023153258aab33311a9c84248d9b7d');
    const conf = readFileSync(join(ROOT, 'nginx/nginx.conf'), 'utf8');
    expect(conf).toMatch(/location = \/brand\/apibase-logo\.png \{[^}]*image\/png/);
  });
  it('/logo.png is 918x918 and not the old pixel-knight bytes', () => {
    const b = bytes('static/logo.png');
    expect(dims(b)).toEqual([918, 918]);
    expect(sha(b)).not.toBe('998ac36ae9d5ca790080f8cd1e9810e9964f30459749e51a22c66c1d903b7c8e');
  });
  it('/icon.png is 256x256 and not the old blue icon bytes', () => {
    const b = bytes('static/icon.png');
    expect(dims(b)).toEqual([256, 256]);
    expect(sha(b)).not.toBe('55e4be25879d8a46d0a4327c76c485f494e56d269f08fd96edb1ece4e0bdc66c');
  });
});

describe('T-1142 registration routes: 30 per address per hour, one shared bucket', () => {
  it('refuses call 31 of one address with 429 and not the first call of another', async () => {
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json());
    app.use(agentsRouter);
    app.use(errorHandlerMiddleware);
    const server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/agents`;
    const call = (route: 'register' | 'auto', address: string) =>
      fetch(`${base}/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': address },
        body: JSON.stringify({ agent_name: 'n', agent_version: '1' }),
      });
    const serviceCalls = () =>
      jest.mocked(registerAgent).mock.calls.length +
      jest.mocked(autoRegisterAnonymous).mock.calls.length;

    try {
      for (let i = 0; i < 30; i++) {
        expect((await call(i % 2 ? 'auto' : 'register', '203.0.113.1')).status).toBe(201);
      }
      expect(serviceCalls()).toBe(30);

      for (const route of ['auto', 'register'] as const) {
        const refused = await call(route, '203.0.113.1');
        expect(refused.status).toBe(429);
        const retryAfter = Number(refused.headers.get('retry-after'));
        expect(retryAfter).toBeGreaterThan(0);
        expect(retryAfter).toBeLessThanOrEqual(3600);
        expect(await refused.json()).toMatchObject({
          error: 'rate_limit_exceeded',
          message: 'Too many registrations from this address. Try again later.',
          retry_after: retryAfter,
        });
      }
      expect(serviceCalls()).toBe(30);

      expect((await call('auto', '198.51.100.2')).status).toBe(201);
    } finally {
      server.close();
    }
  });
});
