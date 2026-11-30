import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  toCsv,
  downloadCsv,
  buildShareUrl,
  copyShareLink,
  printReport,
  reportFilename,
} from './export';

interface Row {
  x: string;
}
const col = { header: 'x', value: (r: Row) => r.x };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // Drop any object-URL polyfill a test attached to the shared URL global.
  delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
  delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
});

describe('toCsv', () => {
  it('emits a header line + CRLF-joined data rows', () => {
    const csv = toCsv(
      [
        { header: 'a', value: (r: { a: string; b: string }) => r.a },
        { header: 'b', value: (r: { a: string; b: string }) => r.b },
      ],
      [{ a: '1', b: '2' }],
    );
    expect(csv).toBe('a,b\r\n1,2');
  });

  it('RFC-4180 quotes cells with a comma, quote, or newline', () => {
    const csv = toCsv([col], [{ x: 'a,b' }, { x: 'a"b' }, { x: 'a\nb' }]);
    expect(csv).toBe('x\r\n"a,b"\r\n"a""b"\r\n"a\nb"');
  });

  it('guards formula-injection cells beginning = + - @', () => {
    const csv = toCsv([col], [{ x: '=CMD()' }, { x: '+1' }, { x: '-1' }, { x: '@ref' }]);
    expect(csv).toBe("x\r\n'=CMD()\r\n'+1\r\n'-1\r\n'@ref");
  });

  it('passes numeric cells through untouched (no injection prefix)', () => {
    const csv = toCsv([{ header: 'n', value: (r: { n: number }) => r.n }], [{ n: 42 }, { n: -3 }]);
    expect(csv).toBe('n\r\n42\r\n-3');
  });
});

describe('downloadCsv', () => {
  it('no-ops safely (returns false) when createObjectURL is unavailable', () => {
    // jsdom leaves URL.createObjectURL undefined.
    expect(downloadCsv('f.csv', 'a,b')).toBe(false);
  });

  it('creates an object URL and clicks a download anchor when supported', () => {
    const createObjectURL = vi.fn(() => 'blob:stub');
    const revokeObjectURL = vi.fn();
    (URL as unknown as { createObjectURL: unknown }).createObjectURL = createObjectURL;
    (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = revokeObjectURL;
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    expect(downloadCsv('report.csv', 'a,b\r\n1,2')).toBe(true);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
  });
});

describe('buildShareUrl', () => {
  it('pins since/until and merges only non-empty extras onto a path', () => {
    const url = buildShareUrl(
      { since: 'S', until: 'U' },
      { event: 'purchase', blank: '' },
      '/leads',
    );
    expect(url).toBe('/leads?since=S&until=U&event=purchase');
  });

  it('defaults to a querystring-only (current-page) link', () => {
    expect(buildShareUrl({ since: 'S', until: 'U' })).toBe('?since=S&until=U');
  });
});

describe('copyShareLink', () => {
  it('writes the resolved absolute URL to a stubbed clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    const ok = await copyShareLink('/cross-site?since=2026-06-16&until=2026-07-16');
    expect(ok).toBe(true);
    const arg = writeText.mock.calls[0][0] as string;
    expect(arg).toContain('/cross-site?since=2026-06-16');
    expect(arg).toContain('until=2026-07-16');
  });

  it('resolves false when the Clipboard API is unavailable', async () => {
    vi.stubGlobal('navigator', {});
    expect(await copyShareLink('/x')).toBe(false);
  });
});

describe('printReport', () => {
  it('calls window.print when available', () => {
    const print = vi.fn();
    vi.stubGlobal('print', print);
    expect(printReport()).toBe(true);
    expect(print).toHaveBeenCalledTimes(1);
  });

  it('no-ops (returns false) when print is unavailable', () => {
    vi.stubGlobal('print', undefined);
    expect(printReport()).toBe(false);
  });
});

describe('reportFilename', () => {
  it('encodes section + window dates', () => {
    expect(
      reportFilename('cross-site-covisitation', {
        since: '2026-06-16T00:00:00.000Z',
        until: '2026-07-16T00:00:00.000Z',
      }),
    ).toBe('cross-site-covisitation_2026-06-16_2026-07-16.csv');
  });
});
