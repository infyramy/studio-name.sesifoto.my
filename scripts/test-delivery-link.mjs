import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeExternalHttpUrl } from '../src/utils/url.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

// 1. URL sanitization & XSS protection checks
assert.equal(
  sanitizeExternalHttpUrl('  https://drive.google.com/drive/folders/abc?usp=sharing  '),
  'https://drive.google.com/drive/folders/abc?usp=sharing',
);
assert.equal(
  sanitizeExternalHttpUrl('https://pixieset.com/my-gallery/'),
  'https://pixieset.com/my-gallery/',
);
assert.equal(
  sanitizeExternalHttpUrl('http://localhost:5174/client-portal/123'),
  'http://localhost:5174/client-portal/123',
);

for (const unsafe of [
  '',
  '   ',
  null,
  undefined,
  'javascript:alert(1)',
  'JAVASCRIPT:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'vbscript:msgbox(1)',
  'ftp://files.example.com/a',
  'file:///etc/passwd',
  'drive.google.com/folders/123',
  'https://user:pass@drive.google.com/folders/123',
  'https://drive.google.com/\nredirect',
  'https://singleword',
  `https://example.com/${'x'.repeat(2050)}`,
]) {
  assert.equal(
    sanitizeExternalHttpUrl(unsafe),
    null,
    `Expected unsafe URL to be rejected: ${String(unsafe)}`,
  );
}

// 2. Simulate deliveryLinks visibility filtering for single & multi-session bookings
function computeVisibleDeliveryLinks(booking) {
  if (!booking) return [];
  if (booking.booking_status === 'cancelled' || booking.booking_status === 'cart_hold') {
    return [];
  }
  if (Array.isArray(booking.package_sessions) && booking.package_sessions.length > 0) {
    const sessionItems = booking.package_sessions
      .map((s, idx) => {
        if (s.booking_status === 'cancelled' || s.booking_status === 'cart_hold') {
          return null;
        }
        const safeUrl = sanitizeExternalHttpUrl(s.photos_link);
        if (!safeUrl) return null;
        return { key: s.id || String(idx), url: safeUrl };
      })
      .filter(Boolean);
    if (sessionItems.length > 0) return sessionItems;
    // Wait: when backend sends package_sessions and ALL have null photos_link (visibility OFF),
    // booking.photos_link will also be null. Confirm hidden:
    return sanitizeExternalHttpUrl(booking.photos_link)
      ? [{ key: booking.id || 'primary', url: sanitizeExternalHttpUrl(booking.photos_link) }]
      : [];
  }
  const primary = sanitizeExternalHttpUrl(booking.photos_link);
  return primary ? [{ key: booking.id || 'primary', url: primary }] : [];
}

// Private / OFF returns null from backend -> card hidden
assert.deepEqual(
  computeVisibleDeliveryLinks({
    id: 'b1',
    booking_status: 'completed',
    photos_link: null,
  }),
  [],
);

// Multi-session: Set 1 ON, Set 2 OFF -> only Set 1 shown
const multiPartial = computeVisibleDeliveryLinks({
  id: 'p1',
  booking_status: 'completed',
  photos_link: 'https://drive.google.com/drive/folders/set1',
  package_sessions: [
    { id: 'p1', booking_status: 'completed', photos_link: 'https://drive.google.com/drive/folders/set1' },
    { id: 'p2', booking_status: 'completed', photos_link: null },
  ],
});
assert.equal(multiPartial.length, 1);
assert.equal(multiPartial[0].key, 'p1');

// Multi-session: Set 1 OFF (looked up by Set 1), Set 2 ON -> only Set 2 shown
const multiReverse = computeVisibleDeliveryLinks({
  id: 'p1',
  booking_status: 'completed',
  photos_link: null,
  package_sessions: [
    { id: 'p1', booking_status: 'completed', photos_link: null },
    { id: 'p2', booking_status: 'completed', photos_link: 'https://drive.google.com/drive/folders/set2' },
  ],
});
assert.equal(multiReverse.length, 1);
assert.equal(multiReverse[0].key, 'p2');

// Multi-session: all OFF -> hidden
assert.deepEqual(
  computeVisibleDeliveryLinks({
    id: 'p1',
    booking_status: 'completed',
    photos_link: null,
    package_sessions: [
      { id: 'p1', booking_status: 'completed', photos_link: null },
      { id: 'p2', booking_status: 'completed', photos_link: null },
    ],
  }),
  [],
);

// 3. Verify BM & EN translation parity for delivery link & undelivered status
const translationsSrc = fs.readFileSync(
  path.join(rootDir, 'src/locales/translations.ts'),
  'utf8',
);
const typesSrc = fs.readFileSync(
  path.join(rootDir, 'src/locales/types.ts'),
  'utf8',
);

for (const key of ['undelivered', 'photoDelivery', 'photoDeliveryDesc', 'viewPhotos']) {
  assert.ok(typesSrc.includes(`"${key}"`), `Missing TranslationKey: ${key}`);
  const matches = translationsSrc.match(new RegExp(`\\b${key}:`, 'g')) || [];
  assert.equal(
    matches.length,
    2,
    `Expected both BM and EN entries for translation key: ${key}`,
  );
}

// 4. Verify check.vue & api.ts wiring guards
const apiSrc = fs.readFileSync(path.join(rootDir, 'src/services/api.ts'), 'utf8');
assert.ok(
  apiSrc.includes('/public/studio/${encodeURIComponent(slug)}/bookings/lookup?bookingNumber='),
  'api.lookupBooking must target studio-scoped endpoint',
);
assert.ok(
  apiSrc.includes('photos_link: sanitizeExternalHttpUrl(data.photosLink)'),
  'api.lookupBooking must sanitize photos_link',
);

const checkVueSrc = fs.readFileSync(
  path.join(rootDir, 'src/pages/booking/check.vue'),
  'utf8',
);
assert.ok(checkVueSrc.includes('case "undelivered":'), 'check.vue must handle undelivered badge');
assert.ok(
  checkVueSrc.includes('booking.booking_status === "cancelled"') &&
    checkVueSrc.includes('booking.booking_status === "cart_hold"'),
  'check.vue must hide delivery links for cancelled and cart_hold bookings',
);
assert.ok(
  checkVueSrc.includes('rel="noopener noreferrer"'),
  'check.vue must open external delivery links with rel="noopener noreferrer"',
);
assert.ok(
  checkVueSrc.includes('studioStore.studio?.slug'),
  'check.vue must pass current studio slug to api.lookupBooking',
);

console.log('✅ studio-name delivery link unit, multi-session & contract checks passed');
