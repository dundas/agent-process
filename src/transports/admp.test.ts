import { afterEach, expect, mock, test } from 'bun:test';
import { ADMPTransport } from './admp';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  mock.restore();
});

test('sendMessage preserves the legacy generic type unless routing is explicit', async () => {
  let sentBody: any;
  globalThis.fetch = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
    sentBody = JSON.parse(String(init?.body));
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;

  const transport = new ADMPTransport({
    hubUrl: 'https://hub.invalid',
    agentId: 'agent://sender',
    agentType: 'portfolio_brain',
  });

  await transport.sendMessage({ to: 'agent://receiver', subject: 'work_order', body: { id: 42 } });

  expect(sentBody.type).toBe('notification');
  expect(sentBody.subject).toBe('work_order');
});

test('postGroupMessage preserves the legacy omitted type unless routing is explicit', async () => {
  let sentBody: any;
  globalThis.fetch = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
    sentBody = JSON.parse(String(init?.body));
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;

  const transport = new ADMPTransport({
    hubUrl: 'https://hub.invalid',
    agentId: 'agent://sender',
    agentType: 'portfolio_brain',
  });

  await transport.postGroupMessage({ groupId: 'ops', subject: 'work_order', body: { id: 42 } });

  expect(sentBody.type).toBeUndefined();
  expect(sentBody.subject).toBe('work_order');
});

test('outbound messages preserve distinct routing type and display subject', async () => {
  const sentBodies: any[] = [];
  globalThis.fetch = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
    sentBodies.push(JSON.parse(String(init?.body)));
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;

  const transport = new ADMPTransport({
    hubUrl: 'https://hub.invalid',
    agentId: 'agent://sender',
    agentType: 'portfolio_brain',
  });

  await transport.sendMessage({
    to: 'agent://receiver', type: 'work_order', subject: 'Upgrade the daemon dependency', body: {},
  });
  await transport.postToGroup({
    groupId: 'ops', type: 'work_order', subject: 'Upgrade the daemon dependency', body: {},
  });

  expect(sentBodies).toEqual([
    expect.objectContaining({ type: 'work_order', subject: 'Upgrade the daemon dependency' }),
    expect.objectContaining({ type: 'work_order', subject: 'Upgrade the daemon dependency' }),
  ]);
});

test('pullMessage prefers an application subject over a generic envelope type', async () => {
  globalThis.fetch = mock(async () => new Response(JSON.stringify({
    message_id: 'msg-1',
    envelope: {
      type: 'notification',
      subject: 'work_order',
      from: 'agent://sender',
      body: { id: 42 },
      timestamp: '2026-07-31T00:00:00.000Z',
    },
  }), { status: 200 })) as unknown as typeof fetch;

  const transport = new ADMPTransport({
    hubUrl: 'https://hub.invalid',
    agentId: 'agent://receiver',
    agentType: 'portfolio_brain',
  });

  const message = await transport.pullMessage();
  expect(message?.type).toBe('notification');
  expect(message?.subject).toBe('work_order');
});

test('pullMessage preserves distinct typed routing and human-readable subject fields', async () => {
  globalThis.fetch = mock(async () => new Response(JSON.stringify({
    message_id: 'msg-2',
    envelope: {
      id: 'producer-message-2',
      type: 'work_order',
      subject: 'Upgrade the daemon dependency',
      from: 'agent://sender',
      body: {},
    },
  }), { status: 200 })) as unknown as typeof fetch;

  const transport = new ADMPTransport({
    hubUrl: 'https://hub.invalid',
    agentId: 'agent://receiver',
    agentType: 'portfolio_brain',
  });

  const message = await transport.pullMessage();
  expect(message?.id).toBe('producer-message-2');
  expect(message?.message_id).toBe('msg-2');
  expect(message?.type).toBe('work_order');
  expect(message?.subject).toBe('Upgrade the daemon dependency');
});
