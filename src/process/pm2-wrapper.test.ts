import { expect, mock, test } from 'bun:test';

const flushCalls: unknown[][] = [];

const fakeClient = {
  connect(first: unknown, second?: (error: Error | null) => void) {
    const callback = typeof first === 'function' ? first : second;
    callback?.(null);
  },
  disconnect() {},
  flush(...args: unknown[]) {
    flushCalls.push(args);
    const callback = args.at(-1);
    if (typeof callback === 'function') callback(null);
  },
};

mock.module('pm2', () => ({ default: fakeClient }));

const { PM2 } = await import('./pm2-wrapper');

test('flush without a selector passes undefined so PM2 flushes every process log', async () => {
  flushCalls.length = 0;
  const pm2 = new PM2();

  await pm2.connect(true);
  await pm2.flush();
  pm2.disconnect();

  expect(flushCalls).toHaveLength(1);
  expect(flushCalls[0]).toHaveLength(2);
  expect(flushCalls[0][0]).toBeUndefined();
  expect(typeof flushCalls[0][1]).toBe('function');
});
