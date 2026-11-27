const admin = require('firebase-admin');
const { removeInvalidPushTokens } = require('./pushDevices');

const INVALID_TOKEN_ERROR_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

function isInvalidTokenError(error) {
  return !!error?.code && INVALID_TOKEN_ERROR_CODES.has(error.code);
}

// Initialize Firebase Admin SDK
//
// The customer app and the driver app live in separate Firebase projects, and a
// service account can only send pushes to apps in its own project. So we keep
// two Admin apps:
//   - default app  -> customer app project (FIREBASE_SERVICE_ACCOUNT, or the fallbacks below)
//   - "driver" app -> driver app project   (FIREBASE_DRIVER_SERVICE_ACCOUNT)
// If FIREBASE_DRIVER_SERVICE_ACCOUNT is unset, driver pushes fall back to the
// default app (the old single-project behaviour).
//
// Default app credential sources, in order:
// 1. FIREBASE_SERVICE_ACCOUNT env var (JSON string of service account)
// 2. GOOGLE_APPLICATION_CREDENTIALS env var (path to service-account.json)
// 3. service-account.json file in project root

const DRIVER_APP_NAME = 'driver';

function initializeDriverFirebase() {
  if (!process.env.FIREBASE_DRIVER_SERVICE_ACCOUNT) return null;
  const existing = admin.apps.find((app) => app && app.name === DRIVER_APP_NAME);
  if (existing) return existing;
  try {
    const serviceAccount = JSON.parse(process.env.FIREBASE_DRIVER_SERVICE_ACCOUNT);
    const app = admin.initializeApp(
      { credential: admin.credential.cert(serviceAccount) },
      DRIVER_APP_NAME
    );
    console.log('[firebase] Initialized driver app with FIREBASE_DRIVER_SERVICE_ACCOUNT env var');
    return app;
  } catch (err) {
    console.error('[firebase] Failed to initialize driver app:', err.message);
    return null;
  }
}

function initializeFirebase() {
  const existingDefault = admin.apps.find((app) => app && app.name === '[DEFAULT]');
  if (existingDefault) {
    return existingDefault;
  }

  try {
    // Option 1: FIREBASE_SERVICE_ACCOUNT env var (JSON string — best for Render)
    if (process.env.FIREBASE_SERVICE_ACCOUNT) {
      const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
      });
      console.log('[firebase] Initialized with FIREBASE_SERVICE_ACCOUNT env var');
      return admin.app();
    }

    // Option 2: GOOGLE_APPLICATION_CREDENTIALS env var (path to file)
    if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      admin.initializeApp({
        credential: admin.credential.applicationDefault(),
      });
      console.log('[firebase] Initialized with GOOGLE_APPLICATION_CREDENTIALS');
      return admin.app();
    }

    // Option 3: service-account.json in project root
    const path = require('path');
    const fs = require('fs');
    const saPath = path.join(__dirname, '../../service-account.json');
    if (fs.existsSync(saPath)) {
      const serviceAccount = require(saPath);
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
      });
      console.log('[firebase] Initialized with service-account.json file');
      return admin.app();
    }

    console.warn('[firebase] No Firebase credentials found. Push notifications will not work.');
    console.warn('[firebase] Set FIREBASE_SERVICE_ACCOUNT env var or place service-account.json in backend root.');
    return null;
  } catch (err) {
    console.error('[firebase] Failed to initialize:', err.message);
    return null;
  }
}

const defaultApp = initializeFirebase();
const driverApp = initializeDriverFirebase();

function messagingFor(audience) {
  if (audience === 'driver' && driverApp) return driverApp.messaging();
  return defaultApp ? defaultApp.messaging() : null;
}

/**
 * Send FCM push notification to multiple device tokens.
 * @param {string[]} tokens - Array of FCM device tokens
 * @param {object} notification - { title, body }
 * @param {object} [data] - Optional data payload
 * @param {object} [options] - Optional per-message overrides
 * @param {string} [options.androidChannelId] - Android notification channel id (defaults to the general channel)
 * @param {string} [options.androidSound] - Android raw resource name, no extension (e.g. "alert_sonar")
 * @param {string} [options.apnsSound] - APNs bundled sound file name, with extension (e.g. "alert_sonar.caf")
 * @param {'customer'|'driver'} [options.audience] - Which app's Firebase project to send through (defaults to customer)
 * @returns {Promise<{ successCount: number, failureCount: number, failedTokens: string[], invalidTokens: string[], cleanedInvalidTokens: number }>}
 */
async function sendPushNotifications(tokens, notification, data = {}, options = {}) {
  const messaging = messagingFor(options.audience);
  if (!messaging) {
    console.warn('[firebase] Not initialized — skipping push notification');
    return {
      successCount: 0,
      failureCount: tokens.length,
      failedTokens: tokens,
      invalidTokens: [],
      cleanedInvalidTokens: 0,
    };
  }

  if (!tokens || tokens.length === 0) {
    return {
      successCount: 0,
      failureCount: 0,
      failedTokens: [],
      invalidTokens: [],
      cleanedInvalidTokens: 0,
    };
  }

  // Convert all data values to strings (FCM requirement)
  const stringData = {};
  for (const [key, value] of Object.entries(data)) {
    stringData[key] = String(value);
  }

  const androidChannelId = options.androidChannelId || 'carryon_notifications';
  const androidSound = options.androidSound || 'default';
  // APNs custom sounds carry their file extension; the generic default does not.
  const apnsSound = options.apnsSound || 'default';

  const message = {
    notification: {
      title: notification.title,
      body: notification.body,
    },
    data: stringData,
    android: {
      priority: 'high',
      notification: {
        channelId: androidChannelId,
        sound: androidSound,
      },
    },
    apns: {
      payload: {
        aps: {
          alert: {
            title: notification.title,
            body: notification.body,
          },
          sound: apnsSound,
          badge: 1,
        },
      },
    },
  };

  const results = {
    successCount: 0,
    failureCount: 0,
    failedTokens: [],
    invalidTokens: [],
    cleanedInvalidTokens: 0,
  };

  // Use sendEachForMulticast for batch sending
  if (tokens.length === 1) {
    try {
      await messaging.send({ ...message, token: tokens[0] });
      results.successCount = 1;
    } catch (err) {
      console.error(`[firebase] Failed to send to token: ${err.message}`);
      results.failureCount = 1;
      results.failedTokens.push(tokens[0]);
      if (isInvalidTokenError(err)) {
        results.invalidTokens.push(tokens[0]);
      }
    }
  } else {
    try {
      const response = await messaging.sendEachForMulticast({
        ...message,
        tokens,
      });
      results.successCount = response.successCount;
      results.failureCount = response.failureCount;
      response.responses.forEach((resp, idx) => {
        if (!resp.success) {
          console.error(`[firebase] Failed to send to token ${idx}: ${resp.error?.message}`);
          results.failedTokens.push(tokens[idx]);
          if (isInvalidTokenError(resp.error)) {
            results.invalidTokens.push(tokens[idx]);
          }
        }
      });
    } catch (err) {
      console.error(`[firebase] Batch send failed: ${err.message}`);
      results.failureCount = tokens.length;
      results.failedTokens = [...tokens];
    }
  }

  const uniqueInvalidTokens = Array.from(new Set(results.invalidTokens));
  results.invalidTokens = uniqueInvalidTokens;
  if (uniqueInvalidTokens.length > 0) {
    try {
      const cleanupResult = await removeInvalidPushTokens(uniqueInvalidTokens);
      results.cleanedInvalidTokens = cleanupResult.deletedDevices;
      console.log(
        `[firebase] Removed ${cleanupResult.deletedDevices} invalid push device(s) and cleared ${cleanupResult.clearedLegacyDriverTokens} legacy driver token(s)`
      );
    } catch (err) {
      console.error('[firebase] Failed to cleanup invalid FCM tokens:', err.message);
    }
  }

  console.log(`[firebase] Push results: ${results.successCount} sent, ${results.failureCount} failed`);
  return results;
}

module.exports = { sendPushNotifications };
