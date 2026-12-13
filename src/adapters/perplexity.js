const BaseAdapter = require('./base');

// Perplexity AI — browser-based, no login required.
// Each message navigates to a new answer page (perplexity.ai/search/...).
// Response is extracted from the prose/answer container once streaming stops.

class PerplexityAdapter extends BaseAdapter {
  constructor() {
    super('perplexity');
    this.url = 'https://www.perplexity.ai';
    this.requiresBrowser = true;
  }

  async init(context) {
    this.page = await context.newPage();

    await this.page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
    await this.page.setUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    );

    await this.page.goto(this.url, { waitUntil: 'domcontentloaded', timeout: 30000 });

    this.ready = true;
    console.log('[Perplexity] Ready (no login needed)');
  }

  async isLoggedIn() { return true; }

  async sendMessage(message) {
    if (!this.ready) throw new Error('Perplexity not ready');

    // Always start from home for a fresh question
    await this.page.goto(this.url, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // Perplexity home has a textarea for the question
    const input = await this.page.waitForSelector(
      'textarea, input[type="text"][placeholder]',
      { timeout: 15000 }
    );

    const beforeLen = await this.page.evaluate(() => document.body.innerText.length);

    await input.click();
    await this.page.keyboard.type(message, { delay: 20 });
    await this.page.keyboard.press('Enter');

    // After submission Perplexity navigates to /search/<slug>
    await this.page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});

    return this._waitForAnswer(beforeLen, message);
  }

  async _waitForAnswer(beforeLen, userMessage, timeout = 90000) {
    const deadline = Date.now() + timeout;
    const minExpected = beforeLen + userMessage.length + 30;

    // Wait for the page content to grow
    await this.page.waitForFunction(
      (min) => document.body.innerText.length > min,
      { timeout: 20000 },
      minExpected
    ).catch(() => {});

    // Poll until text stabilises (streaming done)
    let prevLen = 0, stable = 0;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 700));
      const len = await this.page.evaluate(() => document.body.innerText.length);
      if (len > minExpected && len === prevLen) {
        if (++stable >= 3) break;
      } else {
        stable = 0;
        prevLen = len;
      }
    }

    // Try targeted selectors first (Perplexity renders answer in .prose blocks)
    const reply = await this.page.evaluate((userMsg) => {
      // 1. Try specific answer containers
      const candidates = [
        ...document.querySelectorAll('.prose, [class*="prose"], [class*="answer"], [class*="AnswerBody"]'),
      ];
      if (candidates.length > 0) {
        const text = candidates.map(el => el.innerText.trim()).join('\n\n').trim();
        if (text.length > 20) return text;
      }

      // 2. Snapshot fallback: grab text that appeared after the user's question
      const full = document.body.innerText;
      const idx = full.lastIndexOf(userMsg);
      const raw = idx !== -1 ? full.slice(idx + userMsg.length) : full;

      const noiseRe = /^(copy|share|follow.up|perplexity|search|home|library|sign in|log in|focus|images|videos|pro|ask anything|\d+\s*sources?)$/i;

      return raw
        .split('\n')
        .map(l => l.trim())
        .filter(l => l.length > 2 && !noiseRe.test(l))
        .join('\n')
        .trim()
        .slice(0, 4000);
    }, userMessage);

    if (!reply) throw new Error('Could not extract Perplexity response');
    return reply;
  }
}

module.exports = PerplexityAdapter;
