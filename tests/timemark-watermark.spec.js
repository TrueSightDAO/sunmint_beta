// Timemark watermark → tree location (Gary, 2026-12-17: "Where there is a
// watermark the app should default to it").
//
// Fixtures are real CRF Anapu Timemark photos from TrueSightDAO/sunmint
// images/ (re-encoded smaller):
//   watermark_a.jpg  → 3.522742°S, 51.575320°W  (Edgar_20261214194959_285)
//   watermark_b.jpg  → 3.522716°S, 51.574659°W  (Edgar_20261015021935_103 — a
//                      "pseudo tree" today: submitted with blank coordinates)
//   no_watermark.jpg → no Timemark text        (Edgar_20260929175720_165)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, expect } = require('@playwright/test');
const { stubSubmit } = require('./helpers');

const FIX = path.join(__dirname, 'fixtures', 'timemark');

// A photo "just taken" (File.lastModified = now) …
const fresh = (file) => ({ name: file, mimeType: 'image/jpeg', buffer: fs.readFileSync(path.join(FIX, file)) });
// … versus one taken hours earlier and uploaded later from the gallery.
function backlog(file) {
  const p = path.join(os.tmpdir(), 'backlog_' + file);
  fs.copyFileSync(path.join(FIX, file), p);
  const t = new Date(Date.now() - 3 * 3600 * 1000);
  fs.utimesSync(p, t, t);
  return p;
}

// The app registers a service worker; requests issued through it bypass
// page.route(), so a stubbed submit would leak to the LIVE Edgar endpoint.
// Block service workers AND fail closed on any unstubbed Edgar call.
test.use({ serviceWorkers: 'block' });
test.beforeEach(async ({ context }) => {
  await context.route('https://edgar.truesight.me/**', (route) => route.abort());
});
// A device fix deliberately ~100 m away from both watermarks.
const DEVICE = { latitude: -3.5229190, longitude: -51.5749705, accuracy: 12 };

async function readWith(page, file) {
  return page.evaluate(async (u) => {
    const blob = await (await fetch(u)).blob();
    return window.TimemarkWatermark.read(blob);
  }, `/tests/fixtures/timemark/${file}`);
}

test.describe('TimemarkWatermark.read', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.waitForFunction(() => !!window.TimemarkWatermark);
  });

  test('reads the burned-in coordinates exactly', async ({ page }) => {
    const a = await readWith(page, 'watermark_a.jpg');
    expect(a).not.toBeNull();
    expect(a.lat).toBeCloseTo(-3.522742, 6);
    expect(a.lng).toBeCloseTo(-51.575320, 6);
    const b = await readWith(page, 'watermark_b.jpg');
    expect(b).not.toBeNull();
    expect(b.lat).toBeCloseTo(-3.522716, 6);
    expect(b.lng).toBeCloseTo(-51.574659, 6);
  });

  test('returns null (never a guess) when there is no watermark', async ({ page }) => {
    expect(await readWith(page, 'no_watermark.jpg')).toBeNull();
  });
});

async function submitWithPhoto(page, file, upload) {
  const bodies = [];
  await page.context().route('**/dao/submit_contribution', async (route) => {
    bodies.push(route.request().postDataBuffer().toString('latin1').replace(/\r\n/g, '\n'));
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: '{"ok":true,"fileUploadedToGithub":true}',
    });
  });
  await page.goto('/');
  await page.waitForFunction(() => !!window.TimemarkWatermark);
  // let the device fix arrive
  await page.waitForTimeout(300);
  await page.setInputFiles('#treePhotoFile', upload || fresh(file));
  await expect(page.locator('#retakeBtn')).toBeVisible();
  const status = await page.locator('#cameraStatus').textContent();
  await page.click('#treeSubmitBtn');
  await expect.poll(() => bodies.length, { timeout: 15000 }).toBeGreaterThan(0);
  return { status, body: bodies[0] };
}

test.describe('tree planting submission location', () => {
  test.use({ geolocation: DEVICE, permissions: ['geolocation'] });

  test('watermark wins over the device fix; device fix is sent as provenance', async ({ page }) => {
    const { status, body } = await submitWithPhoto(page, 'watermark_a.jpg');
    expect(status).toMatch(/3\.522742/);
    expect(body).toContain('- Latitude: -3.522742\n');
    expect(body).toContain('- Longitude: -51.57532\n');
    expect(body).toContain('- Location Source: watermark\n');
    expect(body).toContain('- Device Latitude: -3.522919');
    expect(body).toContain('- Device Accuracy (m): 12');
  });

  test('no watermark and no EXIF → fresh device fix, labelled device', async ({ page }) => {
    const { body } = await submitWithPhoto(page, 'no_watermark.jpg');
    expect(body).toContain('- Latitude: -3.522919\n');
    expect(body).toContain('- Location Source: device\n');
  });

  test('a watermark location never carries over to the next photo', async ({ page }) => {
    await submitWithPhoto(page, 'watermark_b.jpg');
    // Next tree: a photo with no watermark must not inherit -3.522716.
    const bodies = [];
    await page.context().unroute('**/dao/submit_contribution');
    await page.context().route('**/dao/submit_contribution', async (route) => {
      bodies.push(route.request().postDataBuffer().toString('latin1').replace(/\r\n/g, '\n'));
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true,"fileUploadedToGithub":true}' });
    });
    await page.setInputFiles('#treePhotoFile', fresh('no_watermark.jpg'));
    await expect(page.locator('#retakeBtn')).toBeVisible();
    await page.click('#treeSubmitBtn');
    await expect.poll(() => bodies.length, { timeout: 15000 }).toBeGreaterThan(0);
    expect(bodies[0]).not.toContain('-3.522716');
    expect(bodies[0]).toContain('- Location Source: device\n');
  });
});

test.describe('without any location', () => {
  test.use({ permissions: [] });

  test('no location → submit is held until the farmer chooses; Cancel sends nothing', async ({ page }) => {
    const bodies = [];
    await page.context().route('**/dao/submit_contribution', (route) => {
      bodies.push(1);
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true,"fileUploadedToGithub":true}' });
    });
    let dialogText = '';
    page.on('dialog', (d) => { dialogText = d.message(); d.dismiss(); });
    await page.goto('/');
    await page.waitForFunction(() => !!window.TimemarkWatermark);
    await page.setInputFiles('#treePhotoFile', fresh('no_watermark.jpg'));
    await expect(page.locator('#retakeBtn')).toBeVisible();
    await page.click('#treeSubmitBtn');
    await expect(page.locator('#treeStatus')).toHaveClass(/error/, { timeout: 20000 });
    expect(dialogText).toMatch(/localiza|location/i);
    await page.waitForTimeout(1000);
    expect(bodies.length).toBe(0);
    // the photo is kept for the retry
    await expect(page.locator('#retakeBtn')).toBeVisible();
  });

  test('no location + explicit OK → sent, labelled none (never silently blank)', async ({ page }) => {
    page.on('dialog', (d) => d.accept());
    const { body } = await submitWithPhoto(page, 'no_watermark.jpg');
    expect(body).toContain('- Latitude: \n- Longitude: \n');
    expect(body).toContain('- Location Source: none\n');
  });

  test('watermark photo needs no GPS and no confirmation', async ({ page }) => {
    let dialogs = 0;
    page.on('dialog', (d) => { dialogs++; d.dismiss(); });
    const { body } = await submitWithPhoto(page, 'watermark_b.jpg');
    expect(body).toContain('- Latitude: -3.522716\n');
    expect(body).toContain('- Location Source: watermark\n');
    expect(dialogs).toBe(0);
  });
});

test.describe('backlog: gallery photo taken long before upload', () => {
  test.use({ geolocation: DEVICE, permissions: ['geolocation'] });

  test('watermark still read; no GPS wait, no dialog', async ({ page }) => {
    let dialogs = 0;
    page.on('dialog', (d) => { dialogs++; d.dismiss(); });
    const { body } = await submitWithPhoto(page, 'watermark_a.jpg', backlog('watermark_a.jpg'));
    expect(body).toContain('- Latitude: -3.522742\n');
    expect(body).toContain('- Location Source: watermark\n');
    expect(body).not.toContain('- Device Latitude:');
    expect(dialogs).toBe(0);
  });

  test('no readable watermark: never the phone\'s current position, no dialog', async ({ page }) => {
    let dialogs = 0;
    page.on('dialog', (d) => { dialogs++; d.accept(); });
    const t0 = Date.now();
    const { body } = await submitWithPhoto(page, 'no_watermark.jpg', backlog('no_watermark.jpg'));
    expect(body).toContain('- Latitude: \n- Longitude: \n');
    expect(body).toContain('- Location Source: none\n');
    expect(body).not.toContain('- Device Latitude:');
    expect(dialogs).toBe(0);
    expect(Date.now() - t0).toBeLessThan(10000);
  });
});
