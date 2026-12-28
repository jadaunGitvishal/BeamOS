'use strict';

// How one-time codes reach a phone. lib/otp.js uses whichever sender OTP_SENDER names
// and knows nothing else about it, so adding a real SMS sender means adding an entry
// here (and its settings in config.js); the sign-in code does not change.
//
// A sender is:
//   test       true: codes are not really delivered. Refused in production, and numbers
//              verified with it don't count once another sender is used.
//   problem()  null when its settings are usable, else what is wrong (startup refuses).
//   canSend(phone)    may this E.164 number get a code?
//   makeCode()        optional: the 6-digit code to use instead of a random one.
//   async send(phone, code)   delivers it; throws when that fails. Never log the code.

const config = require('../config');
const { normalizePhone } = require('./field-phone');

const dummyNumbers = () =>
  String(config.otpDummyNumbers || '').split(',').map((n) => n.trim()).filter(Boolean);

const SENDERS = {
  // For trying OTP sign-in without an SMS provider: sends nothing. The code is
  // OTP_DUMMY_CODE, and only the numbers in OTP_DUMMY_NUMBERS can use it.
  dummy: {
    test: true,
    problem() {
      if (!/^\d{6}$/.test(config.otpDummyCode || '')) return 'OTP_DUMMY_CODE must be 6 digits';
      const numbers = dummyNumbers();
      if (!numbers.length) return 'OTP_DUMMY_NUMBERS must list the test numbers';
      if (numbers.some((n) => !normalizePhone(n))) return 'OTP_DUMMY_NUMBERS has a number that is not valid';
      return null;
    },
    canSend: (phone) => dummyNumbers().some((n) => normalizePhone(n) === phone),
    makeCode: () => config.otpDummyCode,
    async send() {},
  },
};

module.exports = { SENDERS };
