const BaseAdapter = require('./base');

// HuggingFace Chat (huggingface.co/chat)
// No login required. Uses SSE streaming via requestfinished interception.
// HuggingFace Chat SSE format:
//   data: {"type":"token","token":{"text":" hello",...}}
//   data: {"type":"finalAnswer","generated_text":"full reply here"}

class HuggingFaceAdapter extends BaseAdapter {
  constructor() {
    super('huggingface');
    this.url = 'https://huggingface.co/chat';
    this._queue = [];
  }

  async init(context) {
    this.page = await context.newPage();

    await this.page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
    await this.page.setUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    );

    // Intercept SSE response from /chat/conversation/<id>
    this.page.on('requestfinished', async (request) => {
      const url = request.url();
      if (!url.includes('/chat/conversation/') || request.method() !== 'POST') return;
      if (!this._queue.length) return;

      const { resolve, reject } = this._queue.shift();
      try {
        const response = request.response();
        const text = await response.text();
        const reply = this._parseSSE(text);
        reply ? resolve(reply) : reject(new Error('Empty response from HuggingFace'));
      } catch (err) {
        reject(err);
      }
    });

    this.page.on('requestfailed', (request) => {
      const url = request.url();
      if (!url.includes('/chat/conversation/') || request.method() !== 'POST') return;
      if (!this._queue.length) return;
      const { reject } = this._queue.shift();
      reject(new Error(`Network error: ${request.failure()?.errorText}`));
    });

    await this.page.goto(this.url, { waitUntil: 'networkidle0', timeout: 30000 });

    const textarea = await this.page.$('textarea');
    this.ready = !!textarea;
    console.log(this.ready
      ? '[HuggingFace] Ready (no login needed)'
      : '[HuggingFace] WARNING: could not find textarea');
  }

  async isLoggedIn() { return true; }

  async sendMessage(message) {
    if (!this.ready) throw new Error('HuggingFace not ready');

    // If we're on a conversation page, go back to home for a fresh chat
    const currentUrl = this.page.url();
    if (currentUrl.includes('/chat/conversation/')) {
      await this.page.goto(this.url, { waitUntil: 'domcontentloaded', timeout: 20000 });
    }

    const textarea = await this.page.waitForSelector('textarea', { timeout: 15000 });

    const responsePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this._queue.findIndex(e => e.resolve === resolve);
        if (idx !== -1) this._queue.splice(idx, 1);
        reject(new Error('Response timeout (90s) — HuggingFace did not reply'));
      }, 90000);

      this._queue.push({
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject:  (err) => { clearTimeout(timer); reject(err); },
      });
    });

    // Set textarea value using native setter (React-controlled)
    await textarea.click();
    await this.page.evaluate((el, msg) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(el, msg);
      el.dispatchEvent(new Event('input',  { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, textarea, message);

    // Try to find and click a submit button, fall back to Enter
    const clicked = await this.page.evaluate(() => {
      const btns = [...document.querySelectorAll('button')];
      // Look for a submit button near the textarea
      const sub = btns.find(b =>
        (b.type === 'submit' && !b.disabled) ||
        (b.getAttribute('aria-label') || '').toLowerCase().includes('send') ||
        (b.innerText || '').trim().toLowerCase() === 'send'
      );
      if (sub) { sub.click(); return true; }
      // Try any enabled button that is a sibling/near the form
      const form = document.querySelector('form');
      if (form) {
        const fb = form.querySelector('button:not([disabled])');
        if (fb) { fb.click(); return true; }
      }
      return false;
    });

    if (!clicked) await this.page.keyboard.press('Enter');

    return responsePromise;
  }

  _parseSSE(raw) {
    let finalText = '';
    let tokenText = '';

    for (const line of raw.split('\n')) {
      if (!line.startsWith('data: ')) continue;
      const d = line.slice(6).trim();
      if (d === '[DONE]') break;
      try {
        const p = JSON.parse(d);
        // Prefer finalAnswer (complete, no streaming artifacts)
        if (p.type === 'finalAnswer' && p.generated_text) {
          finalText = p.generated_text;
        } else if (p.type === 'token' && p.token?.text) {
          tokenText += p.token.text;
        }
      } catch {}
    }

    return (finalText || tokenText).trim();
  }
}

module.exports = HuggingFaceAdapter;
