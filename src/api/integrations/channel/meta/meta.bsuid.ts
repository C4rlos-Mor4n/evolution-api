// Business-scoped user IDs (BSUID) of the WhatsApp Cloud API.
// https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids
//
// A BSUID is an ISO 3166 alpha-2 country code, a period and up to 128 alphanumeric characters
// (US.13491208655302741918). Parent BSUIDs add "ENT." (US.ENT.11815799212886844830). Meta rejects the
// request if any part is changed, so a BSUID must never go through createJid/digit stripping.

export const BSUID_JID_SUFFIX = '@bsuid';

const BSUID_PATTERN = /^[A-Za-z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/;

/** Returns the bare BSUID when `value` is one (with or without the @bsuid suffix), otherwise null. */
export function parseBsuid(value: unknown): string | null {
  if (typeof value !== 'string') return null;

  let candidate = value.trim();
  if (candidate.endsWith(BSUID_JID_SUFFIX)) {
    candidate = candidate.slice(0, -BSUID_JID_SUFFIX.length);
  }

  return BSUID_PATTERN.test(candidate) ? candidate : null;
}

export function bsuidJid(bsuid: string): string {
  return `${bsuid}${BSUID_JID_SUFFIX}`;
}
