import { describe, expect, it } from 'vitest';
import { isPushEndpoint } from '../src/worker/push';

describe('isPushEndpoint', () => {
  it('takes the browser push services', () => {
    for (const u of [
      'https://fcm.googleapis.com/fcm/send/abc:def',
      'https://updates.push.services.mozilla.com/wpush/v2/gAAA',
      'https://web.push.apple.com/QGx1',
      'https://wns2-par02p.notify.windows.com/w/?token=x',
    ]) expect(isPushEndpoint(u)).toBe(true);
  });
  it('refuses anything else', () => {
    for (const u of [
      'https://attacker.example/push',
      'http://fcm.googleapis.com/fcm/send/x',
      'https://fcm.googleapis.com:8443/fcm/send/x',
      'https://user:pw@fcm.googleapis.com/x',
      'https://evilpush.apple.com/x',
      'https://fcm.googleapis.com.attacker.example/x',
      'https://169.254.169.254/latest',
      'not a url',
      42,
      'https://fcm.googleapis.com/' + 'x'.repeat(1000),
    ]) expect(isPushEndpoint(u)).toBe(false);
  });
});
