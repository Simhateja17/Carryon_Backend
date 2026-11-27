const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');
const { adminAuth } = require('./middleware/adminAuth');
const prisma = require('./lib/prisma');
const {
  legacyApiHeaders,
  mountVersionedMiddleware,
  mountVersionedRoute,
} = require('./routes/mountApiRoutes');

// Initialize Firebase Admin SDK early
require('./lib/firebase');

const app = express();

// The API runs behind a single reverse proxy (nginx / load balancer). Trust one
// hop so req.ip is the real client IP from X-Forwarded-For. Without this, every
// request looks like it comes from the proxy, so the rate limiters below put all
// users in one bucket and OTP login locks out everyone after 10 attempts.
app.set('trust proxy', 1);

// Middleware
const allowedOrigins = process.env.FRONTEND_URL
  ? process.env.FRONTEND_URL.split(',').map(s => s.trim())
  : [];
const corsOptions = allowedOrigins.length > 0
  ? { origin: allowedOrigins, credentials: true }
  : (process.env.NODE_ENV === 'production' ? { origin: false } : undefined);
app.use(cors(corsOptions));
app.use(helmet());
app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev', {
  skip: (req, res) => process.env.NODE_ENV === 'production' && res.statusCode === 404,
}));
app.use('/api/v1/stripe/webhook', express.raw({ type: 'application/json' }), require('./routes/stripe-webhook.routes'));
app.use('/api/stripe/webhook', legacyApiHeaders, express.raw({ type: 'application/json' }), require('./routes/stripe-webhook.routes'));
app.use(express.json({
  limit: '100kb',
  verify: (req, _res, buf) => {
    if (req.originalUrl?.includes('/auth/hooks/send-sms')) {
      req.rawBody = Buffer.from(buf);
    }
  },
}));

// Rate limiting
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10, // 10 OTP requests per 15 min per IP
  message: { success: false, message: 'Too many attempts. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});
const walletLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 5, // 5 wallet operations per minute
  message: { success: false, message: 'Too many requests. Please wait a moment.' },
  standardHeaders: true,
  legacyHeaders: false,
});
const locationLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  message: { success: false, message: 'Too many location requests. Please wait a moment.' },
  standardHeaders: true,
  legacyHeaders: false,
});
mountVersionedMiddleware(app, '/auth/send-otp', authLimiter);
mountVersionedMiddleware(app, '/auth/verify-otp', authLimiter);
mountVersionedMiddleware(app, '/auth/refresh', authLimiter);
mountVersionedMiddleware(app, '/driver/auth/send-otp', authLimiter);
mountVersionedMiddleware(app, '/driver/auth/verify-otp', authLimiter);
mountVersionedMiddleware(app, '/wallet/topup', walletLimiter);
mountVersionedMiddleware(app, '/wallet/pay', walletLimiter);
mountVersionedMiddleware(app, '/location', locationLimiter);

// Health check
app.get('/health', async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'ok', database: 'ok' });
  } catch (err) {
    console.error('[health] Database connectivity check failed:', err.message);
    res.status(503).json({ status: 'error', database: 'unreachable' });
  }
});

// Storage diagnostic — protected with admin auth, no key prefixes exposed
app.get('/health/storage', adminAuth, async (req, res) => {
  const { checkStorageHealth } = require('./lib/supabase');

  try {
    const includeProbe = req.query.probe === '1' || req.query.probe === 'true';
    const health = await checkStorageHealth({ probe: includeProbe });
    res.status(health.status === 'ok' ? 200 : 503).json(health);
  } catch (err) {
    console.error('[health/storage] unexpected error:', err.message);
    res.status(503).json({ status: 'error', storage: 'unreachable' });
  }
});

// Routes
console.log('[app] Mounting routes...');
mountVersionedRoute(app, '/auth', require('./routes/auth.routes'));
mountVersionedRoute(app, '/auth/hooks', require('./routes/auth-hooks.routes'));
mountVersionedRoute(app, '/users', require('./routes/user.routes'));
mountVersionedRoute(app, '/addresses', require('./routes/address.routes'));
mountVersionedRoute(app, '/bookings', require('./routes/booking.routes'));
mountVersionedRoute(app, '/vehicles', require('./routes/vehicle.routes'));
mountVersionedRoute(app, '/location', require('./routes/location.routes'));
mountVersionedRoute(app, '/upload', require('./routes/upload.routes'));
mountVersionedRoute(app, '/promo', require('./routes/promo.routes'));
mountVersionedRoute(app, '/chat', require('./routes/chat.routes'));
mountVersionedRoute(app, '/wallet', require('./routes/wallet.routes'));
mountVersionedRoute(app, '/payments', require('./routes/payment.routes'));
mountVersionedRoute(app, '/support', require('./routes/support.routes'));
mountVersionedRoute(app, '/ratings', require('./routes/rating.routes'));
mountVersionedRoute(app, '/invoices', require('./routes/invoice.routes'));
mountVersionedRoute(app, '/app-config', require('./routes/app-config.routes'));

// Driver routes
mountVersionedRoute(app, '/driver/auth', require('./routes/driver-auth.routes'));
mountVersionedRoute(app, '/driver/onboarding', require('./routes/driver-onboarding.routes'));
mountVersionedRoute(app, '/driver/profile', require('./routes/driver-profile.routes'));
mountVersionedRoute(app, '/driver/documents', require('./routes/driver-documents.routes'));
mountVersionedRoute(app, '/driver/upload', require('./routes/driver-upload.routes'));
mountVersionedRoute(app, '/driver/vehicle', require('./routes/driver-vehicle.routes'));
mountVersionedRoute(app, '/driver/jobs', require('./routes/driver-jobs.routes'));
mountVersionedRoute(app, '/driver', require('./routes/driver-demand.routes'));
mountVersionedRoute(app, '/driver/earnings', require('./routes/driver-earnings.routes'));
mountVersionedRoute(app, '/driver/ratings', require('./routes/driver-ratings.routes'));
mountVersionedRoute(app, '/driver/support', require('./routes/driver-support.routes'));
mountVersionedRoute(app, '/driver/notifications', require('./routes/driver-notifications.routes'));
mountVersionedRoute(app, '/driver/chat', require('./routes/driver-chat.routes'));
mountVersionedRoute(app, '/driver/payouts', require('./routes/driver-payouts.routes'));

// Admin routes (protected by admin key)
mountVersionedRoute(app, '/admin/notifications', require('./routes/admin-notifications.routes'), adminAuth);
mountVersionedRoute(app, '/admin/drivers', require('./routes/admin-drivers.routes'), adminAuth);
mountVersionedRoute(app, '/admin/payouts', require('./routes/admin-payouts.routes'), adminAuth);
mountVersionedRoute(app, '/admin/extra-charges', require('./routes/admin-extra-charges.routes'), adminAuth);
mountVersionedRoute(app, '/admin/command-center', require('./routes/admin-command-center.routes'), adminAuth);
mountVersionedRoute(app, '/admin/maps', require('./routes/admin-maps.routes'), adminAuth);
mountVersionedRoute(app, '/admin/safety-fraud', require('./routes/admin-safety-fraud.routes'), adminAuth);
mountVersionedRoute(app, '/admin/pricing', require('./routes/admin-pricing.routes'), adminAuth);
mountVersionedRoute(app, '/admin/settings', require('./routes/admin-settings.routes'), adminAuth);
mountVersionedRoute(app, '/admin/bookings', require('./routes/admin-bookings.routes'), adminAuth);
mountVersionedRoute(app, '/admin/customers', require('./routes/admin-customers.routes'), adminAuth);
mountVersionedRoute(app, '/admin/revenue', require('./routes/admin-revenue.routes'), adminAuth);
mountVersionedRoute(app, '/admin/analytics', require('./routes/admin-analytics.routes'), adminAuth);
mountVersionedRoute(app, '/admin/support', require('./routes/admin-support.routes'), adminAuth);
mountVersionedRoute(app, '/admin/users', require('./routes/admin-users.routes'), adminAuth);
console.log('[app] All routes mounted');

// Error handling
app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
