/** T-1141: the container nginx restores the client address from the host proxy and forwards a one-entry list. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');

/** File text without whole-line comments. */
function read(file: string): string {
  return readFileSync(join(ROOT, file), 'utf8').replace(/^\s*(#|\/\/).*$/gm, '');
}

/** Every `location ... { ... }` block, braces matched. */
function locations(conf: string): Array<{ name: string; body: string }> {
  return [...conf.matchAll(/^\s*location\s+([^{\n]*?)\s*\{/gm)].map((m) => {
    const open = (m.index ?? 0) + m[0].length;
    let depth = 1;
    let end = open;
    for (; end < conf.length && depth > 0; end++) {
      if (conf[end] === '{') depth++;
      else if (conf[end] === '}') depth--;
    }
    return { name: m[1], body: conf.slice(open, end - 1) };
  });
}

/** Trimmed lines whose first word is the directive. */
function directive(text: string, name: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.split(/\s+/)[0] === name);
}

function proxied(file: string) {
  const conf = read(file);
  const blocks = locations(conf).filter((l) => directive(l.body, 'proxy_pass').length > 0);
  // No proxy_pass may sit outside the blocks the parser found.
  expect(blocks.length).toBeGreaterThan(0);
  expect(blocks.flatMap((l) => directive(l.body, 'proxy_pass'))).toHaveLength(
    directive(conf, 'proxy_pass').length,
  );
  return blocks;
}

const REAL_IP = 'proxy_set_header X-Real-IP $remote_addr;';
const FORWARDED = 'proxy_set_header X-Forwarded-For $remote_addr;';

describe('T-1141 real client address', () => {
  it('trusts exactly the docker bridge range and reads X-Real-IP', () => {
    const conf = read('nginx/nginx.conf');
    expect(directive(conf, 'set_real_ip_from')).toEqual(['set_real_ip_from 172.16.0.0/12;']);
    expect(directive(conf, 'real_ip_header')).toEqual(['real_ip_header X-Real-IP;']);
    expect(conf).not.toContain('real_ip_recursive');
  });

  it('every proxied container location overwrites both address headers', () => {
    expect(read('nginx/nginx.conf')).not.toContain('$proxy_add_x_forwarded_for');
    for (const { name, body } of proxied('nginx/nginx.conf')) {
      const headers = directive(body, 'proxy_set_header').filter((l) =>
        /^proxy_set_header\s+X-(Real-IP|Forwarded-For)\s/.test(l),
      );
      expect({ name, headers }).toEqual({ name, headers: [REAL_IP, FORWARDED] });
    }
  });

  it('every proxied host location writes X-Real-IP itself', () => {
    for (const { name, body } of proxied('nginx/apibase-host.conf')) {
      const headers = directive(body, 'proxy_set_header').filter((l) => l.includes('X-Real-IP'));
      expect({ name, headers }).toEqual({ name, headers: [REAL_IP] });
    }
  });

  it('publishes the container nginx on loopback only', () => {
    const lines = read('docker-compose.yml')
      .split('\n')
      .filter((l) => l.includes('8880'))
      .map((l) => l.trim());
    expect(lines).toEqual(['- "127.0.0.1:8880:80"']);
  });

  it('the app trusts one proxy hop', () => {
    expect(read('src/api/app.ts')).toContain("app.set('trust proxy', 1)");
  });
});
