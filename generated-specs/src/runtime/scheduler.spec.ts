import { cronMatches, runScheduled, type SchedulerPort } from './scheduler';

const at = (iso: string) => new Date(iso);

describe('scheduler', () => {
  it('evaluates five-field crons in UTC', () => {
    expect(cronMatches('0 0 * * *', at('2026-03-02T00:00:00Z'))).toBe(true);
    expect(cronMatches('0 0 * * *', at('2026-03-02T00:01:00Z'))).toBe(false);
    expect(cronMatches('*/15 9-17 * * 1-5', at('2026-03-02T09:45:00Z'))).toBe(true);
    expect(cronMatches('*/15 9-17 * * 1-5', at('2026-03-01T09:45:00Z'))).toBe(false);
    expect(cronMatches('30 2 1 1,7 *', at('2026-07-01T02:30:00Z'))).toBe(true);
    // Sunday is 0 or 7; day of month or day of week when both are set.
    expect(cronMatches('0 12 * * 7', at('2026-03-01T12:00:00Z'))).toBe(true);
    expect(cronMatches('0 12 15 * 1', at('2026-03-02T12:00:00Z'))).toBe(true);
    expect(cronMatches('0 12 15 * 1', at('2026-03-03T12:00:00Z'))).toBe(false);
  });

  it('runs the command on every live aggregate, skipping the ones the domain rejects', async () => {
    const calls: string[] = [];
    const port: SchedulerPort = {
      scheduledTargets: async () => [{ tenantId: 't1', id: 'a' }, { tenantId: 't2', id: 'b' }],
      handle: async req => {
        calls.push(`${req.tenantId}/${req.aggregateId}/${req.command}/${req.idempotencyKey}`);
        if (req.aggregateId === 'b') throw Object.assign(new Error('not in that state'), { name: 'DomainValidationError' });
        return {};
      }
    };
    expect(await runScheduled(port, 'Order', 'expire_order', 'cron-1')).toEqual({ ran: 1, skipped: 1 });
    expect(calls).toEqual(['t1/a/expire_order/ghk-schedule:cron-1', 't2/b/expire_order/ghk-schedule:cron-1']);
  });
});
