/**
 * Service Interface
 *
 * All pluggable services implement this interface.
 * The Agent orchestrates service lifecycle.
 */

import type { AgentServer } from './server';

export interface ServiceContext {
  /** The agent's name */
  agentName: string;
  /** The HTTP server instance (for registering routes) */
  server: AgentServer;
  /** The transport instance (for messaging), if configured */
  transport?: Transport;
}

export interface Transport {
  /** Transport name (e.g., 'admp') */
  name: string;
  /** Connect/register with the transport */
  connect(): Promise<void>;
  /** Disconnect from the transport */
  disconnect(): Promise<void>;
  /** Send a message */
  sendMessage(params: { to: string; type?: string; subject: string; body: unknown }): Promise<void>;
  /** Post to a group */
  postToGroup(params: { groupId: string; type?: string; subject: string; body: unknown }): Promise<void>;
  /** Pull a message from inbox */
  pullMessage(): Promise<TransportMessage | null>;
  /** Acknowledge a message */
  ackMessage(messageId: string): Promise<void>;
  /** Negative-acknowledge a message */
  nackMessage(messageId: string): Promise<void>;
}

export interface TransportMessage {
  /** Stable producer/envelope identifier. */
  id: string;
  from: string;
  /** Protocol/application message type, when supplied by the transport. */
  type?: string;
  subject: string;
  body: unknown;
  timestamp: string;
  /** Full envelope from ADMP hub (preserved for handlers) */
  envelope?: unknown;
  /** Hub-assigned delivery ID (for ack/nack and delivery-level dedupe). */
  message_id?: string;
}

/** Normalize either a flat transport message or an ADMP delivery wrapper. */
export function normalizeTransportMessage(rawMessage: unknown): TransportMessage {
  const raw = rawMessage && typeof rawMessage === 'object'
    ? rawMessage as Record<string, any>
    : {};
  const env = raw.envelope && typeof raw.envelope === 'object'
    ? raw.envelope as Record<string, any>
    : raw;
  const has = (value: Record<string, any>, key: string) => Object.prototype.hasOwnProperty.call(value, key);
  const firstPresent = (candidates: Array<[Record<string, any>, string]>, fallback?: unknown) => {
    for (const [value, key] of candidates) {
      if (has(value, key)) return value[key];
    }
    return fallback;
  };

  return {
    id: firstPresent([[env, 'id'], [raw, 'id'], [raw, 'message_id']], 'unknown') as string,
    from: firstPresent([[env, 'from'], [raw, 'from']], 'unknown') as string,
    type: firstPresent([[env, 'type'], [raw, 'type']]) as string | undefined,
    subject: firstPresent([[env, 'subject'], [raw, 'subject']], 'unknown') as string,
    body: firstPresent([[env, 'body'], [raw, 'body']], {}),
    timestamp: firstPresent([[env, 'timestamp'], [raw, 'timestamp']], new Date().toISOString()) as string,
    envelope: env,
    message_id: firstPresent([[raw, 'message_id']]) as string | undefined,
  };
}

export interface Service {
  /** Unique service name */
  name: string;

  /** Called when the agent starts. Register routes, set up timers, etc. */
  start(ctx: ServiceContext): Promise<void>;

  /** Called when the agent stops. Clean up timers, flush buffers, etc. */
  stop(): Promise<void>;

  /** Return service-specific stats for the /status endpoint */
  getStats(): Record<string, unknown>;
}
