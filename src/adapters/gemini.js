const BaseAdapter = require('./base');

class GeminiAdapter extends BaseAdapter {
  constructor() {
    super('gemini');
    this.url = 'https://gemini.google.com';
  }

  async init(context) {
    this.page = await context.newPage();

    if (context._savedCookies) {
      await this.page.setCookie(...context._savedCookies);
    }

    await this.page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    await this.page.setUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    );

    await this.page.goto(`${this.url}/app`, { waitUntil: 'domcontentloaded', timeout: 30000 });

    const loggedIn = await this.isLoggedIn();
    this.ready = loggedIn;
    if (loggedIn) {
      console.log('[Gemini] Logged in and ready');
    } else {
      console.log('[Gemini] Not logged in (guest mode or no session) — use Sessions panel to login');
    }
  }

  async isLoggedIn() {
    try {
      await this.page.waitForSelector('.ql-editor, rich-textarea', { timeout: 10000 });

      // Gemini shows the editor in GUEST mode too — check for real login indicators.
      // A signed-in page has a Google account avatar; guest mode has a "Sign in" link to accounts.google.com.
      const loggedIn = await this.page.evaluate(() => {
        // If there's a link pointing to accounts.google.com we're in guest/signed-out mode
        const signInLink = document.querySelector(
          'a[href*="accounts.google.com"], a[href*="signin"]'
        );
        if (signInLink) return false;

        // Logged-in pages show account profile images served from googleusercontent.com
        const avatar = document.querySelector(
          'img[src*="googleusercontent.com"], img[data-iml]'
        );
        return !!avatar;
      });

      return loggedIn;
    } catch {
      return false;
    }
  }

  async sendMessage(message) {
    if (!this.ready) throw new Error('Gemini not ready — open Sessions and login first');

    // Only navigate if not already on the app page
    const cur = this.page.url();
    if (!cur.startsWith(`${this.url}/app`)) {
      await this.page.goto(`${this.url}/app`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    }

    await this.page.waitForSelector('.ql-editor', { timeout: 15000 });

    const beforeLen = await this.page.evaluate(() => document.body.innerText.length);

    await this.page.click('.ql-editor');
    await this.page.keyboard.type(message, { delay: 15 });

    // Click send button, fall back to Enter
    const clicked = await this.page.evaluate(() => {
      const btn = document.querySelector(
        'button[aria-label*="Send"], button[aria-label*="send"], [data-mat-icon-name="send"]'
      );
      if (btn && !btn.disabled) { btn.click(); return true; }
      return false;
    });
    if (!clicked) await this.page.keyboard.press('Enter');

    return this._waitForStableResponse(beforeLen, message);
  }

  async _waitForStableResponse(beforeLen, userMessage, timeout = 90000) {
    const deadline = Date.now() + timeout;
    const minExpected = beforeLen + userMessage.length + 20;

    // Wait for page to grow (AI started responding)
    await this.page.waitForFunction(
      (min) => document.body.innerText.length > min,
      { timeout: 20000 },
      minExpected
    ).catch(() => {});

    // Poll until length is stable for 3 consecutive checks
    let prevLen = 0;
    let stable = 0;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 600));
      const len = await this.page.evaluate(() => document.body.innerText.length);
      if (len > minExpected && len === prevLen) {
        if (++stable >= 3) break;
      } else {
        stable = 0;
        prevLen = len;
      }
    }

    const reply = await this.page.evaluate((userMsg) => {
      const full = document.body.innerText;
      const idx = full.lastIndexOf(userMsg);
      const raw = idx !== -1 ? full.slice(idx + userMsg.length) : full;

      const noiseRe = /^(copy|like|dislike|share|more|report|good response|bad response|google it|gemini|draft \d+|view drafts?|show drafts?|sign in|⁠|↩|more options)$/i;

      return raw
        .split('\n')
        .map(l => l.trim())
        .filter(l => l.length > 0 && !noiseRe.test(l))
        .join('\n')
        .trim();
    }, userMessage);

    if (!reply || reply.toLowerCase().startsWith('sign in')) {
      throw new Error('Gemini returned a sign-in prompt — open Sessions and login first');
    }
    return reply;
  }
}

module.exports = GeminiAdapter;
