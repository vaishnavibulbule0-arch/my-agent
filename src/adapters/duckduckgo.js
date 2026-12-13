const BaseAdapter = require('./base');

// DuckDuckGo AI Chat (duck.ai)
//
// Approach: use the duck.ai browser UI to send messages.
// The page's own JavaScript automatically handles the VQD proof-of-work
// challenge and all required headers (x-vqd-hash-1, x-fe-signals, etc.)
// We capture the raw /duckchat/v1/chat SSE response via requestfinished
// and parse it — no DOM scraping, no login, no class-name fragility.

class DuckDuckGoAdapter extends BaseAdapter {
  constructor() {
    super('duckduckgo');
    this.url = 'https://duck.ai';
    this._queue = []; // { resolve, reject } for pending sendMessage calls
  }

  async init(context) {
    this.page = await context.newPage();

    await this.page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
    await this.page.setUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    );

    // Capture the SSE response body when the chat API request completes
    this.page.on('requestfinished', async (request) => {
      if (!request.url().includes('/duckchat/v1/chat')) return;
      if (!this._queue.length) return;

      const { resolve, reject } = this._queue.shift();
      try {
        const response = request.response();
        const text = await response.text();
        const reply = this._parseSSE(text);
        reply ? resolve(reply) : reject(new Error('Empty SSE response from duck.ai'));
      } catch (err) {
        reject(err);
      }
    });

    this.page.on('requestfailed', (request) => {
      if (!request.url().includes('/duckchat/v1/chat')) return;
      if (!this._queue.length) return;
      const { reject } = this._queue.shift();
      reject(new Error(`Network error: ${request.failure()?.errorText}`));
    });

    // Load duck.ai — the page auto-fetches auth/token and solves the VQD challenge
    await this.page.goto(this.url, { waitUntil: 'networkidle0', timeout: 30000 });

    // Confirm the textarea is present
    const textarea = await this.page.$('textarea[placeholder]');
    this.ready = !!textarea;
    console.log(this.ready
      ? '[DuckDuckGo] Ready via duck.ai UI + API intercept (no login needed)'
      : '[DuckDuckGo] WARNING: could not find textarea on duck.ai');
  }

  async isLoggedIn() { return true; }

  async sendMessage(message) {
    if (!this.ready) throw new Error('DuckDuckGo not ready');

    const textarea = await this.page.waitForSelector('textarea[placeholder]', { timeout: 15000 });

    // Register promise that resolves when requestfinished fires
    const responsePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this._queue.findIndex(e => e.resolve === resolve);
        if (idx !== -1) this._queue.splice(idx, 1);
        reject(new Error('Response timeout (90s) — duck.ai did not reply'));
      }, 90000);

      this._queue.push({
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject:  (err) => { clearTimeout(timer); reject(err); },
      });
    });

    // Type message using native setter (works with React-controlled textarea)
    await textarea.click();
    await this.page.evaluate((el, msg) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(el, msg);
      el.dispatchEvent(new Event('input',  { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, textarea, message);

    // Click the "Ask" submit button (duck.ai labels it "Ask", not "Send")
    const clicked = await this.page.evaluate(() => {
      const btns = [...document.querySelectorAll('button')];
      const ask = btns.find(b => /^ask$/i.test(b.innerText.trim()));
      if (ask && !ask.disabled) { ask.click(); return true; }
      const sub = btns.find(b => b.type === 'submit' && !b.disabled);
      if (sub) { sub.click(); return true; }
      return false;
    });
    if (!clicked) await this.page.keyboard.press('Enter');

    return responsePromise;
  }

  _parseSSE(raw) {
    let out = '';
    for (const line of raw.split('\n')) {
      if (!line.startsWith('data: ')) continue;
      const d = line.slice(6).trim();
      if (d === '[DONE]') break;
      try { const p = JSON.parse(d); if (p.message) out += p.message; } catch {}
    }
    return out.trim();
  }
}

module.exports = DuckDuckGoAdapter;
