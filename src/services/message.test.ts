import { expect, test } from 'bun:test';
import { MessageService } from './message';
import type { ServiceContext, Transport, TransportMessage } from '../service';

test('defaults to strict subject routing for backward compatibility', async () => {
  let route: ((request: Request) => Promise<Response>) | undefined;
  const seen: string[] = [];
  const service = new MessageService({
    webhookPath: '/messages',
    handlers: {
      work_order: async () => { seen.push('type'); },
      legacy_route: async () => { seen.push('subject'); },
      notification: async () => { seen.push('generic'); },
    },
  });
  const context = {
    agentName: 'test-agent',
    server: {
      addRoute(_method: string, _path: string, handler: typeof route) {
        route = handler;
      },
    },
  } as unknown as ServiceContext;

  await service.start(context);
  const typed: TransportMessage = {
    id: 'typed', from: 'sender', type: 'work_order', subject: 'Human title', body: {}, timestamp: '',
  };
  const legacy: TransportMessage = {
    id: 'legacy', from: 'sender', type: 'notification', subject: 'legacy_route', body: {}, timestamp: '',
  };

  await route!(new Request('https://example.invalid/messages', { method: 'POST', body: JSON.stringify(typed) }));
  await route!(new Request('https://example.invalid/messages', { method: 'POST', body: JSON.stringify(legacy) }));
  await service.stop();

  expect(seen).toEqual(['subject']);
});

test('acknowledges with the hub delivery id while preserving the producer id', async () => {
  let pulled = false;
  let acknowledged: string | undefined;
  let observedProducerId: string | undefined;
  const message: TransportMessage = {
    id: 'producer-id',
    message_id: 'delivery-id',
    from: 'sender',
    type: 'work_order',
    subject: 'Human title',
    body: {},
    timestamp: '',
  };
  const transport: Transport = {
    name: 'fake',
    async connect() {},
    async disconnect() {},
    async sendMessage() {},
    async postToGroup() {},
    async pullMessage() {
      if (pulled) return null;
      pulled = true;
      return message;
    },
    async ackMessage(id) { acknowledged = id; },
    async nackMessage() {},
  };
  const service = new MessageService({
    pollInterval: 1,
    routeBy: 'type',
    handlers: {
      work_order: async (received) => { observedProducerId = received.id; },
    },
  });
  const context = { agentName: 'test-agent', server: {}, transport } as ServiceContext;

  await service.start(context);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await service.stop();

  expect(observedProducerId).toBe('producer-id');
  expect(acknowledged).toBe('delivery-id');
});

test('type routing is explicit and does not fall back to subject handlers', async () => {
  let route: ((request: Request) => Promise<Response>) | undefined;
  const seen: string[] = [];
  const service = new MessageService({
    webhookPath: '/messages',
    routeBy: 'type',
    handlers: {
      work_order: async () => { seen.push('type'); },
      legacy_route: async () => { seen.push('subject'); },
    },
  });
  const context = {
    agentName: 'test-agent',
    server: { addRoute(_method: string, _path: string, handler: typeof route) { route = handler; } },
  } as unknown as ServiceContext;

  await service.start(context);
  await route!(new Request('https://example.invalid/messages', {
    method: 'POST',
    body: JSON.stringify({
      id: 'typed', from: 'sender', type: 'work_order', subject: 'legacy_route', body: {}, timestamp: '',
    }),
  }));
  await service.stop();

  expect(seen).toEqual(['type']);
});

test('typed routing uses subject for configured transport-generic types', async () => {
  let route: ((request: Request) => Promise<Response>) | undefined;
  const seen: string[] = [];
  const service = new MessageService({
    webhookPath: '/messages',
    routeBy: 'type',
    handlers: { work_order: async () => { seen.push('subject'); } },
  });
  const context = {
    agentName: 'test-agent',
    server: { addRoute(_method: string, _path: string, handler: typeof route) { route = handler; } },
  } as unknown as ServiceContext;

  await service.start(context);
  await route!(new Request('https://example.invalid/messages', {
    method: 'POST',
    body: JSON.stringify({ id: 'id', from: 'sender', type: 'notification', subject: 'work_order', body: {} }),
  }));
  await service.stop();

  expect(seen).toEqual(['subject']);
});

test('normalizes a raw ADMP webhook wrapper before typed routing', async () => {
  let route: ((request: Request) => Promise<Response>) | undefined;
  let received: TransportMessage | undefined;
  const service = new MessageService({
    webhookPath: '/messages',
    routeBy: 'type',
    handlers: {
      work_order: async (message) => { received = message; },
    },
  });
  const context = {
    agentName: 'test-agent',
    server: { addRoute(_method: string, _path: string, handler: typeof route) { route = handler; } },
  } as unknown as ServiceContext;

  await service.start(context);
  await route!(new Request('https://example.invalid/messages', {
    method: 'POST',
    body: JSON.stringify({
      message_id: 'delivery-id',
      envelope: {
        id: 'producer-id',
        type: 'work_order',
        subject: 'Human title',
        from: 'agent://sender',
        body: { task: 42 },
        timestamp: '2026-07-31T00:00:00.000Z',
      },
    }),
  }));
  await service.stop();

  expect(received?.id).toBe('producer-id');
  expect(received?.message_id).toBe('delivery-id');
  expect(received?.type).toBe('work_order');
  expect(received?.subject).toBe('Human title');
});

test('webhook normalization preserves explicit empty and null payload values', async () => {
  let route: ((request: Request) => Promise<Response>) | undefined;
  let received: TransportMessage | undefined;
  const service = new MessageService({
    webhookPath: '/messages',
    handlers: { '': async (message) => { received = message; } },
  });
  const context = {
    agentName: 'test-agent',
    server: { addRoute(_method: string, _path: string, handler: typeof route) { route = handler; } },
  } as unknown as ServiceContext;

  await service.start(context);
  await route!(new Request('https://example.invalid/messages', {
    method: 'POST',
    body: JSON.stringify({ id: '', from: '', subject: '', body: null, timestamp: '' }),
  }));
  await service.stop();

  expect(received).toMatchObject({ id: '', from: '', subject: '', body: null, timestamp: '' });
});

test('default subject routing does not synthesize a subject from transport type', async () => {
  let route: ((request: Request) => Promise<Response>) | undefined;
  let handled = false;
  const service = new MessageService({
    webhookPath: '/messages',
    handlers: { work_order: async () => { handled = true; } },
  });
  const context = {
    agentName: 'test-agent',
    server: { addRoute(_method: string, _path: string, handler: typeof route) { route = handler; } },
  } as unknown as ServiceContext;

  await service.start(context);
  await route!(new Request('https://example.invalid/messages', {
    method: 'POST',
    body: JSON.stringify({ id: 'id', from: 'sender', type: 'work_order', body: {} }),
  }));
  await service.stop();

  expect(handled).toBe(false);
});

test('stop unregisters the webhook route so a restart does not leave a stale route', async () => {
  const removed: string[] = [];
  const service = new MessageService({
    webhookPath: '/messages',
    handlers: { work_order: async () => {} },
  });
  const context = {
    agentName: 'test-agent',
    server: {
      addRoute() {},
      removeRoute(method: string, path: string) { removed.push(`${method} ${path}`); },
    },
  } as unknown as ServiceContext;

  await service.start(context);
  await service.stop();

  expect(removed).toContain('POST /messages');
});

test('stop is safe with a minimal server that only implements addRoute', async () => {
  const service = new MessageService({
    webhookPath: '/messages',
    handlers: { work_order: async () => {} },
  });
  const context = {
    agentName: 'test-agent',
    server: { addRoute() {} },
  } as unknown as ServiceContext;

  await service.start(context);
  // Must not throw even though removeRoute is absent.
  await service.stop();
  expect(true).toBe(true);
});
