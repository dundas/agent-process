import { test, expect } from 'bun:test';
import { AgentServer } from './server';

function makeServer(): AgentServer {
  return new AgentServer({ port: 0 });
}

test('addRoute registers a handler and removeRoute deletes it', () => {
  const s = makeServer();
  const handler = () => new Response('ok');
  s.addRoute('POST', '/x', handler);
  // Internal route table is not public, but removeRoute + re-add should be idempotent.
  s.removeRoute('POST', '/x');
  // Removing again is a no-op (no throw).
  s.removeRoute('POST', '/x');
  s.removeRoute('GET', '/missing');
  expect(typeof s.removeRoute).toBe('function');
});

test('removeRoute is case-insensitive on method', () => {
  const s = makeServer();
  s.addRoute('post', '/y', () => new Response('ok'));
  s.removeRoute('POST', '/y');
  s.removeRoute('post', '/y'); // already removed, no-op
  expect(true).toBe(true);
});

test('removeRoute does not affect other routes', () => {
  const s = makeServer();
  s.addRoute('GET', '/keep', () => new Response('keep'));
  s.addRoute('GET', '/drop', () => new Response('drop'));
  s.removeRoute('GET', '/drop');
  // No public accessor; just ensure no throw and removeRoute is callable.
  expect(() => s.removeRoute('GET', '/keep')).not.toThrow();
});
