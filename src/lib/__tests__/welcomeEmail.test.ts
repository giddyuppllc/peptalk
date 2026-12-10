import { shouldSendWelcome } from '../welcomeEmail';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString();

describe('shouldSendWelcome (email confirmation on)', () => {
  it('sends for a freshly confirmed account that has not had it', () => {
    expect(shouldSendWelcome({ welcome_email_sent_at: null }, iso(NOW - 60_000), NOW)).toBe(true);
  });
  it('never sends twice', () => {
    expect(shouldSendWelcome({ welcome_email_sent_at: iso(NOW - DAY) }, iso(NOW - DAY), NOW)).toBe(false);
  });
  it('does not welcome accounts older than a week (they predate the email)', () => {
    expect(shouldSendWelcome({ welcome_email_sent_at: null }, iso(NOW - 8 * DAY), NOW)).toBe(false);
  });
  it('no profile or no creation date = no send', () => {
    expect(shouldSendWelcome(null, iso(NOW), NOW)).toBe(false);
    expect(shouldSendWelcome({ welcome_email_sent_at: null }, null, NOW)).toBe(false);
  });
});
