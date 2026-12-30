'use strict';

function integrationStatus() {
  return {
    otp: false,
    messaging: false,
    mobileMoney: false
  };
}

async function sendPhoneOtp({ phone, code } = {}) {
  return {
    configured: false,
    mode: 'stub',
    channel: 'sms_otp',
    phone: String(phone || ''),
    accepted: false,
    note: 'SMS/OTP provider not connected in this release.'
  };
}

async function sendNotificationMessage({ channel = 'whatsapp', to, message } = {}) {
  return {
    configured: false,
    mode: 'stub',
    channel: String(channel || 'whatsapp'),
    to: String(to || ''),
    accepted: false,
    note: 'External messaging provider (WhatsApp/email) not connected in this release.'
  };
}

async function initiateMobileMoneyPayout({ reference, phone, amountGhs } = {}) {
  return {
    configured: false,
    mode: 'stub',
    provider: 'ghana_momo',
    reference: String(reference || ''),
    phone: String(phone || ''),
    amountGhs: Number(amountGhs || 0),
    accepted: false,
    note: 'Mobile Money payout provider not connected; no transfer initiated.'
  };
}

function verifyMobileMoneyCallback({ rawBody, signature } = {}) {
  return {
    configured: false,
    mode: 'stub',
    verified: false,
    hasPayload: Boolean(rawBody),
    hasSignature: Boolean(signature),
    note: 'Mobile Money webhook signature verification not connected in this release.'
  };
}

module.exports = {
  integrationStatus,
  sendPhoneOtp,
  sendNotificationMessage,
  initiateMobileMoneyPayout,
  verifyMobileMoneyCallback
};
