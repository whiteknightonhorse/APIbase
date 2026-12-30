/**
 * T-1220 (AUDIT-1226-ALERTS): gauges without labels are exported as 0 by every process that imports
 * metrics.service, so a rule on one must name the scrape job of the process that sets it.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';

interface Rule {
  alert: string;
  expr: string;
  for?: string;
}

const doc = parse(
  readFileSync(resolve(__dirname, '../../prometheus/rules/alerts.yml'), 'utf8'),
) as {
  groups: { rules: Rule[] }[];
};
const rules = doc.groups.flatMap((g) => g.rules);
const rule = (name: string): Rule | undefined => rules.find((r) => r.alert === name);

const SCOPED = [
  'geo_db_loaded',
  'geo_db_file_mtime_seconds',
  'refund_payout_last_run_timestamp',
] as const;

describe('alert rules on per-process gauges', () => {
  it.each([
    ['GeoDbMissing', 'geo_db_loaded{job="api"} == 0'],
    ['RefundPayoutRunStale', 'time() - refund_payout_last_run_timestamp{job="worker"} > 8 * 86400'],
    [
      'GeoDbStale',
      'geo_db_file_mtime_seconds{job="api"} > 0 and time() - geo_db_file_mtime_seconds{job="api"} > 45 * 86400',
    ],
  ])('%s', (name, expr) => {
    expect(rule(name)).toMatchObject({ expr, for: '1h' });
  });

  it('every use of these gauges carries a job= matcher', () => {
    const unscoped = rules.filter((r) =>
      SCOPED.some((m) => new RegExp(`\\b${m}\\b(?!\\{[^}]*\\bjob=)`).test(r.expr)),
    );
    expect(unscoped.map((r) => r.alert)).toEqual([]);
  });
});
