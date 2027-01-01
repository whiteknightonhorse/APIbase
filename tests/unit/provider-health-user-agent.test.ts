/**
 * T-1268: a probe block may name its User-Agent; the music entry must send the
 * same one as the music adapter (MusicBrainz requires a contact in it).
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { probeUserAgent } from '../../src/jobs/provider-health.job';
import limits from '../../src/config/provider-limits.json';

const EDUCATION_UA = 'APIbase/1.0 (https://apibase.pro; mailto:contact@apibase.pro)';

describe('probeUserAgent', () => {
  it('returns the configured user_agent, also for education', () => {
    expect(probeUserAgent('music', { user_agent: 'X/1.0' })).toBe('X/1.0');
    expect(probeUserAgent('education', { user_agent: 'X/1.0' })).toBe('X/1.0');
  });

  it('returns the education value for education', () => {
    expect(probeUserAgent('education')).toBe(EDUCATION_UA);
    expect(probeUserAgent('education', { user_agent: '' })).toBe(EDUCATION_UA);
  });

  it('returns the default otherwise', () => {
    expect(probeUserAgent('music')).toBe('APIbase-HealthCheck/2.0');
    expect(probeUserAgent('music', { user_agent: '' })).toBe('APIbase-HealthCheck/2.0');
  });

  it('sends the music adapter USER_AGENT for the music entry', () => {
    const source = readFileSync(join(__dirname, '../../src/adapters/music/index.ts'), 'utf8');
    const adapterUa = /^const USER_AGENT = '([^']+)';$/m.exec(source)?.[1];
    expect(adapterUa).toBeDefined();
    expect(limits.music.probe.user_agent).toBe(adapterUa);
  });
});
