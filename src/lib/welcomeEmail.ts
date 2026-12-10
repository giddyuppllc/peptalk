/**
 * Welcome email for an account that has just become usable.
 *
 * Signup sends it only when Supabase hands back a session, which never
 * happens once email confirmation is on: the session first appears when the
 * user taps the confirmation link (restoreSession) or signs in after
 * confirming (login). So both of those call this. The server claims the send
 * against profiles.welcome_email_sent_at, so it goes once; the 7-day window
 * keeps accounts that predate the welcome email from getting one now.
 */
const WELCOME_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export function shouldSendWelcome(
  profile: { welcome_email_sent_at?: string | null } | null | undefined,
  createdAt: string | null | undefined,
  nowMs: number,
): boolean {
  if (!profile || profile.welcome_email_sent_at) return false;
  const created = createdAt ? Date.parse(createdAt) : NaN;
  return Number.isFinite(created) && nowMs - created <= WELCOME_WINDOW_MS;
}
