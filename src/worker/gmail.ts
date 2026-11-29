// Minimal Gmail API client: OAuth refresh-token exchange, list/get messages, labels, modify.
// Scope gmail.modify (read, label, archive, trash; no permanent delete). Nothing here sends mail.
import type { Env } from './env';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';

export const mailConfigured = (env: Env) => !!(env.GMAIL_CLIENT_ID && env.GMAIL_CLIENT_SECRET && env.GMAIL_REFRESH_TOKEN);

export async function accessToken(env: Env): Promise<string> {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GMAIL_CLIENT_ID!, client_secret: env.GMAIL_CLIENT_SECRET!,
      refresh_token: env.GMAIL_REFRESH_TOKEN!, grant_type: 'refresh_token',
    }),
  });
  const j = await r.json<any>().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`Gmail sign-in failed (${r.status} ${j.error || ''}${j.error === 'invalid_grant' ? ': run npm run gmail:auth again' : ''})`);
  return j.access_token;
}

export class Gmail {
  constructor(private token: string) {}

  private async call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const r = await fetch(`${API}${path}`, { ...init, headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json', ...(init.headers || {}) } });
    if (!r.ok) throw new Error(`Gmail ${init.method || 'GET'} ${path.split('?')[0]} → ${r.status} ${(await r.text().catch(() => '')).slice(0, 160)}`);
    return r.status === 204 ? (undefined as T) : r.json<T>();
  }

  async list(q: string, max: number): Promise<string[]> {
    const r = await this.call<{ messages?: Array<{ id: string }> }>(`/messages?${new URLSearchParams({ q, maxResults: String(max) })}`);
    return (r.messages || []).map((m) => m.id);
  }

  get(id: string): Promise<GmailMessage> { return this.call(`/messages/${id}?format=full`); }

  async labels(): Promise<Array<{ id: string; name: string }>> {
    return (await this.call<{ labels: Array<{ id: string; name: string }> }>('/labels')).labels || [];
  }
  createLabel(name: string): Promise<{ id: string; name: string }> {
    return this.call('/labels', { method: 'POST', body: JSON.stringify({ name, labelListVisibility: 'labelShow', messageListVisibility: 'show' }) });
  }

  batchModify(ids: string[], add: string[], remove: string[] = []): Promise<void> {
    return this.call('/messages/batchModify', { method: 'POST', body: JSON.stringify({ ids, addLabelIds: add, removeLabelIds: remove }) });
  }
  trash(id: string): Promise<unknown> { return this.call(`/messages/${id}/trash`, { method: 'POST' }); }
}

export interface GmailPart { mimeType?: string; headers?: Array<{ name: string; value: string }>; body?: { data?: string; size?: number }; parts?: GmailPart[] }
export interface GmailMessage { id: string; threadId: string; labelIds?: string[]; snippet?: string; internalDate?: string; payload?: GmailPart }

const MAX_PART_B64 = 300_000;

function decodeB64Url(data: string): string {
  let s = data.replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/]/g, '');
  if (s.length > MAX_PART_B64) s = s.slice(0, MAX_PART_B64);   // multiple of 4: whole bytes only
  s += '==='.slice((s.length + 3) % 4);
  const b = atob(s);
  return new TextDecoder().decode(Uint8Array.from(b, (c) => c.charCodeAt(0)));
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href, txt) => `${txt} ${href} `)
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&rsquo;|&#8217;/g, "'")
    .replace(/[ \t\r\f]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
}

function findPart(p: GmailPart | undefined, type: string): GmailPart | null {
  if (!p) return null;
  if (p.mimeType === type && p.body?.data) return p;
  for (const c of p.parts || []) { const f = findPart(c, type); if (f) return f; }
  return null;
}

export interface ParsedMail {
  id: string; threadId: string; receivedAt: string; fromAddr: string; fromName: string; subject: string;
  snippet: string; body: string; listUnsubscribe: boolean; labels: string[];
}

export function parseMessage(m: GmailMessage, maxBody = 8000): ParsedMail {
  const headers = new Map((m.payload?.headers || []).map((h) => [h.name.toLowerCase(), h.value]));
  const from = headers.get('from') || '';
  const addr = (from.match(/<([^>]+)>/)?.[1] || from).trim().toLowerCase();
  const name = from.includes('<') ? from.slice(0, from.indexOf('<')).replace(/"/g, '').trim() : '';
  const plain = findPart(m.payload, 'text/plain');
  const html = plain ? null : findPart(m.payload, 'text/html');
  let body = '';
  try {
    if (plain) body = decodeB64Url(plain.body!.data!);
    else if (html) body = htmlToText(decodeB64Url(html.body!.data!));
  } catch { body = ''; }
  return {
    id: m.id, threadId: m.threadId,
    receivedAt: new Date(Number(m.internalDate) || Date.now()).toISOString(),
    fromAddr: addr, fromName: name, subject: headers.get('subject') || '',
    snippet: (m.snippet || '').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').slice(0, 300),
    body: (body || m.snippet || '').replace(/\r/g, '').slice(0, maxBody),
    listUnsubscribe: headers.has('list-unsubscribe'),
    labels: m.labelIds || [],
  };
}
