export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  ACCESS_TEAM_DOMAIN: string;   // e.g. "yourteam" or "yourteam.cloudflareaccess.com"
  ACCESS_AUD: string;           // Access application AUD tag
  VAPID_PUBLIC_KEY?: string;    // secret: base64url, uncompressed P-256 point
  VAPID_PRIVATE_JWK?: string;   // secret: JSON JWK with d, x, y
  VAPID_SUBJECT: string;        // mailto: or https: contact for push services
  NOTIFY_HOUR: string;          // local hour 0-23
  TIMEZONE: string;             // IANA zone
  DEV_ALLOW_UNAUTH?: string;    // "true" only in .dev.vars for local testing
  PREP_WEBHOOK_URL?: string;    // secret: the Claude routine's webhook URL ("Job Radar prep")
  PREP_WEBHOOK_TOKEN?: string;  // secret: bearer token shown with that webhook, if any
  PREP_WEBHOOK_BETA?: string;   // optional anthropic-beta header value for the webhook
  ALERT_MIN_SCORE?: string;     // strong-match alert threshold (default 85)
  ALERT_EVERY_HOURS?: string;   // at most one strong-match alert per this many hours (default 2)
  QUIET_START?: string;         // local hour quiet hours begin (default 22)
  QUIET_END?: string;           // local hour quiet hours end (default 7)
}

/** YYYY-MM-DD and hour in the configured time zone. */
export function localNow(env: Env, d = new Date()): { day: string; hour: number } {
  const tz = env.TIMEZONE || 'America/Los_Angeles';
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const hour = parseInt(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(d), 10);
  return { day, hour };
}
