'use strict';

// Field technician app: sign-in with a mobile number and a one-time code. The codes and
// every check are those of the web app (POST /api/auth/otp/*, see routes/auth.js); each
// user gets their own role, and the server picks the screens (field_app_mode).
//
// The one difference: a technician-only user (lib/field-technician.js) may sign in here
// although their organization requires Microsoft sign-in. Their session is recorded as
// 'field_otp', which lib/session-policy.js accepts only while they stay technician-only.

const express = require('express');
const router = express.Router();
const { asyncHandler } = require('../lib/async-handler');
const { sendLoginCode, verifyLoginCode } = require('./auth').otpLogin;

router.post('/send-otp', asyncHandler(sendLoginCode));
router.post('/verify-otp', asyncHandler((req, res) => verifyLoginCode(req, res, { fieldApp: true })));

module.exports = router;
