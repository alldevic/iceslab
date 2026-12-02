import { describe, expect, it } from 'vitest';
import { PolicyRuleSchema } from './node-policies.schemas.js';

/**
 * M22.5: `ext:X:Y` in the address list is a domain set; the refusal names
 * `ext-ip:X:Y`, which production learned only by trial.
 */
describe('a rule with ext: in the address list', () => {
  const rule = (ip: string[]) => ({
    match: { domain: [], ip, protocol: [] },
    action: { kind: 'direct' },
  });

  it('names ext-ip: for the set of addresses', () => {
    const r = PolicyRuleSchema.safeParse(rule(['ext:geo-custom-ip:ru-direct']));
    expect(r.success).toBe(false);
    const issue = !r.success ? r.error.issues.find((i) => i.path.join('.') === 'match.ip.0') : undefined;
    expect(issue?.code).toBe('custom');
    expect(issue?.message).toContain('ext-ip:geo-custom-ip:ru-direct');
  });

  it('accepts the ext-ip: form', () => {
    expect(PolicyRuleSchema.safeParse(rule(['ext-ip:geo-custom-ip:ru-direct'])).success).toBe(true);
  });
});
