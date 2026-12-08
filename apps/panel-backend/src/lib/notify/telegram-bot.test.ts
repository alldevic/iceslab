import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCommand, formatStatusMessage, formatUserMessage } from './telegram-bot.js';

describe('parseCommand', () => {
  it('parses a bare command', () => {
    expect(parseCommand('/status')).toEqual({ cmd: 'status', args: [] });
  });
  it('parses a command with args', () => {
    expect(parseCommand('/user alice')).toEqual({ cmd: 'user', args: ['alice'] });
  });
  it('strips a trailing @botname (group mentions) and lowercases', () => {
    expect(parseCommand('/Status@MyBot')).toEqual({ cmd: 'status', args: [] });
  });
  it('tolerates extra whitespace', () => {
    expect(parseCommand('  /user   bob  ')).toEqual({ cmd: 'user', args: ['bob'] });
  });
  it('returns null for non-commands', () => {
    expect(parseCommand('hello')).toBeNull();
    expect(parseCommand('/')).toBeNull();
  });
});

describe('formatStatusMessage', () => {
  it('renders users / nodes / traffic', () => {
    const msg = formatStatusMessage({
      users: { total: 42, onlineNow: 7 },
      system: { onlineNodeCount: 3, totalNodeCount: 4 },
      traffic: { todayBytes: 5 * 1024 * 1024 * 1024 },
    });
    expect(msg).toContain('users: 42 (7 online)');
    expect(msg).toContain('nodes: 3/4 online');
    expect(msg).toContain('traffic today: 5.0 GiB');
  });
});

describe('formatUserMessage', () => {
  it('renders a limited user with expiry', () => {
    const msg = formatUserMessage({
      username: 'alice',
      status: 'active',
      usedBytes: 1024 * 1024 * 1024,
      limitBytes: 10 * 1024 * 1024 * 1024,
      expireAt: new Date('2026-09-01T00:00:00Z'),
      onlineAt: new Date('2026-06-12T10:30:00Z'),
    });
    expect(msg).toContain('*alice*');
    expect(msg).toContain('status: active');
    expect(msg).toContain('traffic: 1.0 GiB / 10 GiB');
    expect(msg).toContain('expires: 2026-09-01');
    expect(msg).toContain('last online: 2026-06-12 10:30');
  });

  it('shows infinity for no limit and never for no expiry/online', () => {
    const msg = formatUserMessage({
      username: 'bob',
      status: 'active',
      usedBytes: 0,
      limitBytes: null,
      expireAt: null,
      onlineAt: null,
    });
    expect(msg).toContain('traffic: 0 B / ∞');
    expect(msg).toContain('expires: never');
    expect(msg).toContain('last online: never');
  });

  it('escapes markdown metacharacters in the username', () => {
    const msg = formatUserMessage({
      username: 'a_b*c',
      status: 'active',
      usedBytes: 0,
      limitBytes: null,
      expireAt: null,
      onlineAt: null,
    });
    expect(msg).toContain('a\\_b\\*c');
  });
});

describe('startTelegramBot getUpdates refusals', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
    vi.doUnmock('../../config.js');
  });

  async function boot(responses: Array<Record<string, unknown>>) {
    vi.useFakeTimers();
    vi.resetModules();
    const warn = vi.fn();
    vi.doMock('../../config.js', () => ({
      config: { TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '1' },
    }));
    vi.doMock('../infra/logger.js', () => ({ getLogger: () => ({ info: vi.fn(), warn }) }));
    vi.doMock('../../prisma.js', () => ({ prisma: {} }));
    vi.doMock('../../modules/dashboard/dashboard.service.js', () => ({ getOverview: vi.fn() }));
    let i = 0;
    const fetchMock = vi.fn(async () => {
      // past the script: a real long poll that never answers
      if (i >= responses.length) return new Promise<Response>(() => {});
      const body = responses[i++]!;
      return { status: Number(body.error_code ?? 200), json: async () => body } as Response;
    });
    vi.stubGlobal('fetch', fetchMock);
    const mod = await import('./telegram-bot.js');
    return { stop: mod.startTelegramBot(), fetchMock, warn };
  }

  const conflict = { ok: false, error_code: 409, description: 'Conflict: webhook is active' };

  it('409 pauses with growing backoff (no hot loop) and warns once', async () => {
    const { stop, fetchMock, warn } = await boot(Array(100).fill(conflict));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_900);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200); // 5 s
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(9_800);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(200); // +10 s
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(1);
    stop();
  });

  it('409 warning repeats no more than once an hour; backoff caps at 2 min', async () => {
    const { stop, fetchMock, warn } = await boot(Array(100).fill(conflict));
    await vi.advanceTimersByTimeAsync(59 * 60_000);
    expect(warn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.length).toBeLessThan(45);
    // 26.3: with the cap at 10 min this would be < 20; the bot is back within 2 min of the conflict ending
    expect(fetchMock.mock.calls.length).toBeGreaterThan(30);
    stop();
  });

  it('401 is warned (token named, once an hour) and keeps the 10 min cap', async () => {
    const { stop, fetchMock, warn } = await boot(Array(100).fill({ ok: false, error_code: 401, description: 'Unauthorized' }));
    await vi.advanceTimersByTimeAsync(59 * 60_000);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('401');
    expect(String(warn.mock.calls[0]![0])).toContain('TELEGRAM_BOT_TOKEN');
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.length).toBeLessThan(20);
    stop();
  });

  it('another refusal (502) is warned once an hour, apart from a 401', async () => {
    const { stop, warn } = await boot([
      { ok: false, error_code: 401 },
      { ok: false, error_code: 502, description: 'Bad Gateway' },
      { ok: false, error_code: 502, description: 'Bad Gateway' },
    ]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(warn).toHaveBeenCalledTimes(2);
    stop();
  });

  it('429 waits retry_after', async () => {
    const { stop, fetchMock } = await boot([
      { ok: false, error_code: 429, parameters: { retry_after: 42 } },
    ]);
    await vi.advanceTimersByTimeAsync(41_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    stop();
  });
});
