import { AppError } from './errors.js';

/**
 * Making real phone calls (2026-12-21): the four REST calls the calling agent
 * needs, and the call-control markup (TwiML) for each moment of a call.
 *
 * ## Why the provider listens and speaks
 *
 * `<Gather input="speech">` transcribes what the person says, in their
 * language, and `<Say>` speaks the reply. So a call needs no speech keys, no
 * audio server and no WebSocket of ours: each turn is one signed webhook in
 * and one short XML document out — and a person may talk over the agent, which
 * the media-stream path (telephony.service.js) cannot offer.
 *
 * Every function takes the account to use: a workspace may bring its own.
 */

const API = 'https://api.twilio.com/2010-04-01';

/** Twilio's codes for things a customer can fix, in words that say how. */
const KNOWN_ERRORS = {
  20003: 'Twilio refused the Account SID or Auth Token.',
  21210: 'That caller number is not verified in this Twilio account.',
  21211: 'The phone number to call is not valid.',
  21212: 'The caller number is not valid.',
  21214: 'The phone number to call cannot be reached.',
  21215: 'This Twilio account may not call that country. Turn it on in Twilio: Voice → Geographic permissions.',
  21216: 'This Twilio account may not call that number.',
  21219: 'A Twilio trial account can only call numbers verified in it. Verify the number, or upgrade the account.',
};

async function request(account, path, { method = 'GET', form } = {}) {
  let response;
  try {
    response = await fetch(`${API}/Accounts/${encodeURIComponent(account.accountSid)}${path}`, {
      method,
      signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: `Basic ${Buffer.from(`${account.accountSid}:${account.authToken}`).toString('base64')}`,
        ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      },
      ...(form ? { body: new URLSearchParams(form) } : {}),
    });
  } catch (cause) {
    throw upstream('Could not reach the phone provider. Try again in a minute.', cause);
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message =
      KNOWN_ERRORS[body.code] ??
      (response.status === 401 ? KNOWN_ERRORS[20003] : `The phone provider refused: ${body.message ?? response.status}`);
    throw upstream(String(message).slice(0, 300));
  }
  return body;
}

/** 422, not 502: nearly all of these are something the customer can put right. */
function upstream(message, cause) {
  return new AppError({ code: 'PHONE_PROVIDER_ERROR', message, status: 422, cause });
}

/** Does the account work, is it a trial, and does it own (or verify) this number? */
export async function checkAccount(account, fromNumber) {
  const profile = await request(account, '.json');
  if (profile.status && profile.status !== 'active') throw upstream(`This Twilio account is ${profile.status}.`);
  const query = `PhoneNumber=${encodeURIComponent(fromNumber)}`;
  const [owned, verified] = await Promise.all([
    request(account, `/IncomingPhoneNumbers.json?${query}`),
    request(account, `/OutgoingCallerIds.json?${query}`),
  ]);
  const number = owned.incoming_phone_numbers?.[0];
  if (!number && !verified.outgoing_caller_ids?.length) {
    throw upstream(`${fromNumber} is not a number of this Twilio account.`);
  }
  if (number && number.capabilities?.voice === false) throw upstream(`${fromNumber} cannot make voice calls.`);
  return { trial: profile.type === 'Trial', owned: Boolean(number) };
}

/** Dial. Returns the provider's call id. */
export async function placeCall(account, { to, from, answerUrl, statusUrl, maxMinutes, record, leaveVoicemail }) {
  const form = [
    ['To', to],
    ['From', from],
    ['Url', answerUrl],
    ['Method', 'POST'],
    ['StatusCallback', statusUrl],
    ['StatusCallbackMethod', 'POST'],
    ...['initiated', 'ringing', 'answered', 'completed'].map((event) => ['StatusCallbackEvent', event]),
    ['Timeout', '30'],
    ['TimeLimit', String(maxMinutes * 60)],
    // To leave a message, wait for the beep; otherwise only find out who answered.
    ['MachineDetection', leaveVoicemail ? 'DetectMessageEnd' : 'Enable'],
    ...(record ? [['Record', 'true']] : []),
  ];
  const call = await request(account, '/Calls.json', { method: 'POST', form });
  return call.sid;
}

const CALL_SID = /^CA[0-9a-f]{32}$/i;
const RECORDING_SID = /^RE[0-9a-f]{32}$/i;

export async function hangUp(account, callSid) {
  if (!CALL_SID.test(callSid ?? '')) return;
  await request(account, `/Calls/${callSid}.json`, { method: 'POST', form: [['Status', 'completed']] });
}

/** The recording's audio. Fetched by id, from the provider only — never from a URL in a webhook. */
export async function fetchRecording(account, recordingSid) {
  if (!RECORDING_SID.test(recordingSid ?? '')) throw upstream('That recording does not exist.');
  const response = await fetch(`${API}/Accounts/${encodeURIComponent(account.accountSid)}/Recordings/${recordingSid}.mp3`, {
    signal: AbortSignal.timeout(30_000),
    headers: { authorization: `Basic ${Buffer.from(`${account.accountSid}:${account.authToken}`).toString('base64')}` },
  });
  if (!response.ok) throw upstream('The recording is not available from the phone provider.');
  return Buffer.from(await response.arrayBuffer());
}

/** `…/Recordings/RE123` → `RE123`, or null for anything else. */
export const recordingSidFrom = (value) => {
  const sid = /RE[0-9a-f]{32}/i.exec(String(value ?? ''))?.[0];
  return sid && RECORDING_SID.test(sid) ? sid : null;
};

// =============================================================================
//  Call-control markup
// =============================================================================

const escapeXml = (value) =>
  String(value ?? '')
    // Control characters are not allowed in XML at all, escaped or not.
    // eslint-disable-next-line no-control-regex -- removing exactly these is the point
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const say = (text, { voice, language }) =>
  `<Say voice="${escapeXml(voice)}" language="${escapeXml(language)}">${escapeXml(text)}</Say>`;
const document = (...lines) => ['<?xml version="1.0" encoding="UTF-8"?>', '<Response>', ...lines, '</Response>'].join('\n');

/** Say something and listen for the answer. Silence is reported too. */
export function listenMarkup(text, { voice, language, speech, turnUrl }) {
  return document(
    `<Gather input="speech" language="${escapeXml(speech)}" speechTimeout="auto" timeout="6" profanityFilter="false" actionOnEmptyResult="true" method="POST" action="${escapeXml(turnUrl)}">`,
    say(text, { voice, language }),
    '</Gather>',
  );
}

export function endMarkup(text, speaker) {
  return document(...(text ? [say(text, speaker)] : []), '<Hangup />');
}

export function transferMarkup(text, number, callerId, speaker) {
  return document(say(text, speaker), `<Dial callerId="${escapeXml(callerId)}">${escapeXml(number)}</Dial>`);
}
