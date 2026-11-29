const { Router } = require('express');
const { createClient } = require('@supabase/supabase-js');
const prisma = require('../lib/prisma');
const { authenticateToken } = require('../middleware/auth');
const { AppError } = require('../middleware/errorHandler');
const { OTP_LENGTH, isValidOtp, normalizeOtp } = require('../lib/otp');
const { getSupabaseAdmin } = require('../lib/supabase');
const { maskEmail } = require('../lib/maskEmail');
const {
  normalizeEmail,
  normalizePhone,
  maskPhone,
  resolveUniqueByPhone,
  assertUniquePhone,
  sendSmsOtp,
  verifySmsOtp,
  sendEmailOtp,
  verifyEmailOtp,
} = require('../services/authOtp');

const router = Router();

const getBearerToken = (header = '') => {
  if (!header || !header.startsWith('Bearer ')) return null;
  return header.split(' ')[1] || null;
};

let _supabaseAuthClient;
function getSupabaseAuthClient() {
  if (!_supabaseAuthClient) {
    _supabaseAuthClient = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_KEY,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      }
    );
  }
  return _supabaseAuthClient;
}

function phoneOnlyEmail(phone) {
  const normalized = normalizePhone(phone);
  if (!normalized) return '';
  return `phone-${normalized.slice(1)}@phone.carryon.local`;
}

function isPhoneOnlyEmail(email = '') {
  return /@phone\.carryon\.local$/.test(email);
}

// POST /api/auth/send-otp — Send OTP via Supabase Auth SMS provider
router.post('/send-otp', async (req, res, next) => {
  const { mode = 'login' } = req.body;
  let email = normalizeEmail(req.body.email);
  const requestedPhone = normalizePhone(req.body.phone);

  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    console.error('[auth] send-otp failed: invalid email payload', {
      rawEmail: req.body.email,
      normalizedEmail: email,
      mode,
      path: req.originalUrl,
      ip: req.ip,
    });
    return next(new AppError('A valid email address is required.', 400));
  }

  try {
    console.log(`[auth] send-otp request for ${email ? maskEmail(email) : maskPhone(requestedPhone)} (mode=${mode})`);
    let phone = requestedPhone;
    let channel = 'sms';

    // Mode-based guards
    if (mode === 'login') {
      const existingUser = email
        ? await prisma.user.findUnique({ where: { email } })
        : await resolveUniqueByPhone({ prisma, model: 'user', phone });
      if (!existingUser) {
        console.error(`[auth] send-otp blocked: login requested for unknown user ${email ? maskEmail(email) : maskPhone(phone)}`);
        return next(new AppError('No account found with this phone number. Please sign up.', 400));
      }
      email = existingUser.email;
      phone = normalizePhone(existingUser.phone);
      if (!phone) {
        if (!email || isPhoneOnlyEmail(email)) {
          return next(new AppError('This account does not have a valid phone number. Please contact support.', 400));
        }
        channel = 'email';
      }
    } else if (mode === 'signup' && !phone && email) {
      // Older app builds sign up with name + email only (no phone field) — verify via email OTP.
      const existingUser = await prisma.user.findUnique({ where: { email } });
      if (existingUser) {
        console.error(`[auth] send-otp blocked: signup requested for existing user ${maskEmail(email)}`);
        return next(new AppError('An account with this email already exists. Please log in.', 400));
      }
      channel = 'email';
    } else if (mode === 'signup') {
      if (!phone) {
        return next(new AppError('A valid phone number is required.', 400));
      }
      if (!email) email = phoneOnlyEmail(phone);
      const existingPhoneUser = await resolveUniqueByPhone({ prisma, model: 'user', phone });
      if (existingPhoneUser) {
        email = existingPhoneUser.email;
        phone = normalizePhone(existingPhoneUser.phone) || phone;
        console.log(`[auth] send-otp treating signup as login for existing phone ${maskPhone(phone)}`);
      } else {
        const existingUser = await prisma.user.findUnique({ where: { email } });
        if (existingUser) {
          console.error(`[auth] send-otp blocked: signup requested for existing user ${maskEmail(email)}`);
          return next(new AppError('An account with this phone number already exists. Please log in.', 400));
        }
        await assertUniquePhone({ prisma, model: 'user', phone });
      }
    } else {
      return next(new AppError('Invalid OTP mode.', 400));
    }

    if (channel === 'email') {
      await sendEmailOtp(email);
      console.log(`[auth] OTP sent to ${maskEmail(email)} via email (mode=${mode})`);
      return res.json({ success: true, message: 'OTP sent successfully.', channel, maskedEmail: maskEmail(email) });
    }

    const sent = await sendSmsOtp(phone);

    console.log(`[auth] OTP sent to ${email ? maskEmail(email) : 'phone-only account'} via SMS ${sent.maskedPhone}`);
    res.json({ success: true, message: 'OTP sent successfully.', channel, maskedPhone: sent.maskedPhone });
  } catch (err) {
    console.error('[auth] send-otp failed: unexpected error', {
      email: maskEmail(email),
      mode,
      message: err.message,
      stack: err.stack,
    });
    next(err);
  }
});

// POST /api/auth/verify-otp — Verify OTP via Supabase Auth SMS provider
router.post('/verify-otp', async (req, res, next) => {
  const { otp, mode = 'login', name = '' } = req.body;
  let email = normalizeEmail(req.body.email);
  const requestedPhone = normalizePhone(req.body.phone);

  if (!otp) {
    console.error('[auth] verify-otp failed: missing required fields', {
      emailProvided: !!email,
      phoneProvided: !!requestedPhone,
      otpProvided: !!otp,
      mode,
      path: req.originalUrl,
      ip: req.ip,
    });
    return next(new AppError('Phone number and OTP are required.', 400));
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return next(new AppError('A valid email address is required.', 400));
  }
  if (!isValidOtp(otp)) {
    return next(new AppError(`OTP must be ${OTP_LENGTH} digits.`, 400));
  }

  try {
    console.log(`[auth] verify-otp request for ${maskEmail(email)} (mode=${mode})`);
    const normalizedOtp = normalizeOtp(otp);
    let phone = requestedPhone;
    let signupExistingPhoneUser = false;
    let channel = 'sms';

    if (mode === 'login') {
      const existingUser = email
        ? await prisma.user.findUnique({ where: { email } })
        : await resolveUniqueByPhone({ prisma, model: 'user', phone });
      if (!existingUser) {
        return next(new AppError('No account found with this phone number. Please sign up.', 400));
      }
      email = existingUser.email;
      phone = normalizePhone(existingUser.phone);
      if (!phone) {
        if (!email || isPhoneOnlyEmail(email)) {
          return next(new AppError('This account does not have a valid phone number. Please contact support.', 400));
        }
        channel = 'email';
      }
    } else if (mode === 'signup' && !phone && email) {
      channel = 'email';
    } else if (mode === 'signup') {
      if (!phone) {
        return next(new AppError('A valid phone number is required.', 400));
      }
      if (!email) email = phoneOnlyEmail(phone);
      const existingPhoneUser = await resolveUniqueByPhone({ prisma, model: 'user', phone });
      if (existingPhoneUser) {
        email = existingPhoneUser.email;
        phone = normalizePhone(existingPhoneUser.phone) || phone;
        signupExistingPhoneUser = true;
      } else {
        await assertUniquePhone({ prisma, model: 'user', phone, excludingEmail: email });
      }
    } else {
      return next(new AppError('Invalid OTP mode.', 400));
    }

    const { token, refreshToken, expiresIn } = channel === 'email'
      ? await verifyEmailOtp({ email, otp: normalizedOtp })
      : await verifySmsOtp({ phone, otp: normalizedOtp });

    // Create or find user in Prisma
    let user = await prisma.user.findUnique({ where: { email } });
    if (!user && phone) {
      const existingPhoneUser = await resolveUniqueByPhone({ prisma, model: 'user', phone });
      if (existingPhoneUser) {
        user = existingPhoneUser;
        email = existingPhoneUser.email;
        phone = normalizePhone(existingPhoneUser.phone) || phone;
        signupExistingPhoneUser = mode === 'signup';
      }
    }
    const isNewUser = !user;
    if (isNewUser && phone) {
      await assertUniquePhone({ prisma, model: 'user', phone, excludingEmail: email });
    }

    if (!user) {
      user = await prisma.user.create({
        data: { email, name, phone, isVerified: true },
      });
    } else {
      await prisma.user.update({
        where: { email },
        data: {
          isVerified: true,
          ...(name && !signupExistingPhoneUser ? { name } : {}),
          ...(phone ? { phone } : {}),
        },
      });
      user = await prisma.user.findUnique({ where: { email } });
    }

    console.log(`[auth] OTP verified for ${maskEmail(email)} via ${channel === 'email' ? 'email' : `SMS ${maskPhone(phone)}`} (mode=${mode})`);
    res.json({
      success: true,
      message: 'OTP verified successfully.',
      token,
      refreshToken,
      expiresIn,
      user,
      isNewUser,
    });
  } catch (err) {
    console.error('[auth] verify-otp failed: unexpected error', {
      email: maskEmail(email),
      mode,
      message: err.message,
      stack: err.stack,
    });
    next(err);
  }
});

// POST /api/auth/refresh — Exchange refresh token for a new session
router.post('/refresh', async (req, res, next) => {
  const { refreshToken } = req.body;

  if (!refreshToken || typeof refreshToken !== 'string') {
    console.error('[auth] refresh failed: missing refresh token', {
      path: req.originalUrl,
      ip: req.ip,
    });
    return next(new AppError('Refresh token is required.', 400));
  }

  try {
    const { data, error } = await getSupabaseAuthClient().auth.refreshSession({
      refresh_token: refreshToken,
    });

    if (error) {
      console.error('[auth] refresh failed: Supabase refresh error', {
        message: error.message,
        status: error.status ?? null,
        code: error.code ?? null,
      });
      return next(new AppError('Session refresh failed. Please log in again.', 401));
    }

    const token = data.session?.access_token;
    const nextRefreshToken = data.session?.refresh_token;
    const expiresIn = data.session?.expires_in;
    if (!token || !nextRefreshToken || !expiresIn) {
      console.error('[auth] refresh failed: missing session tokens in Supabase response', {
        hasSession: !!data.session,
        hasAccessToken: !!token,
        hasRefreshToken: !!nextRefreshToken,
        hasExpiresIn: expiresIn != null,
      });
      return next(new AppError('Session refresh failed. Please log in again.', 401));
    }

    res.json({
      success: true,
      message: 'Session refreshed successfully.',
      token,
      refreshToken: nextRefreshToken,
      expiresIn,
    });
  } catch (err) {
    console.error('[auth] refresh failed: unexpected error', {
      message: err.message,
      stack: err.stack,
    });
    next(err);
  }
});

// POST /api/auth/logout — Revoke current refresh tokens for this session
router.post('/logout', authenticateToken, async (req, res, next) => {
  const accessToken = getBearerToken(req.headers.authorization);
  if (!accessToken) {
    return next(new AppError('Authentication required', 401));
  }

  try {
    const { error } = await getSupabaseAdmin().auth.admin.signOut(accessToken, 'global');

    if (error && ![401, 403, 404].includes(error.status ?? 0)) {
      console.error('[auth] logout failed: Supabase signOut error', {
        email: maskEmail(req.user?.email),
        message: error.message,
        status: error.status ?? null,
        code: error.code ?? null,
      });
      return next(new AppError('Logout failed. Please try again.', 500));
    }

    res.json({ success: true, message: 'Logged out successfully.' });
  } catch (err) {
    console.error('[auth] logout failed: unexpected error', {
      email: maskEmail(req.user?.email),
      message: err.message,
      stack: err.stack,
    });
    next(err);
  }
});

// POST /api/auth/sync — Create or find User by email from Supabase JWT
router.post('/sync', authenticateToken, async (req, res, next) => {
  try {
    const { email } = req.user;
    const { name = '', phone = '' } = req.body;
    console.log('[auth] POST sync — email:', maskEmail(email));

    let user = await prisma.user.findUnique({ where: { email } });
    const isNewUser = !user;

    if (!user) {
      user = await prisma.user.create({
        data: { email, name, phone, isVerified: true },
      });
      console.log('[auth] sync — created new user id:', user.id);
    } else {
      console.log('[auth] sync — found existing user id:', user.id);
    }

    res.json({ success: true, user, isNewUser });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
