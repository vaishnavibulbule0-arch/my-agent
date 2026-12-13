const BaseAdapter = require('./base');

class ChatGPTAdapter extends BaseAdapter {
  constructor() {
    super('chatgpt');
    this.url = 'https://chatgpt.com';
    this.mode = 'anon'; // 'anon' or 'auth'
  }

  async init(context) {
    this.page = await context.newPage();

    if (context._savedCookies?.length) {
      await this.page.setCookie(...context._savedCookies);
    }

    await this.page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });

      // DOM → Markdown converter that preserves code-block fences
      window._domToMd = function domToMd(node) {
        if (node.nodeType === 3) return node.textContent;
        const tag = node.tagName?.toUpperCase();
        if (!tag || tag === 'SCRIPT' || tag === 'STYLE' || tag === 'SVG') return '';
        if (tag === 'BR') return '\n';
        if (tag === 'PRE') {
          const code = node.querySelector('code');
          const lang = (code?.className || '').match(/language-(\w+)/)?.[1] || 'bash';
          return '\n```' + lang + '\n' + (code || node).textContent.trim() + '\n```\n';
        }
        const inner = [...node.childNodes].map(domToMd).join('');
        const BLOCK = ['P','DIV','LI','H1','H2','H3','H4','H5','H6','UL','OL','BLOCKQUOTE'];
        return BLOCK.includes(tag) ? inner + '\n' : inner;
      };
    });
    await this.page.setUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    );

    // Try loading the page; if cookies cause a broken state, reload clean
    try {
      await this.page.goto(this.url, { waitUntil: 'networkidle0', timeout: 30000 });
    } catch (e) {
      // Navigation may fail if cookies cause an immediate redirect loop
      await this.page.goto(this.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    }
    await new Promise(r => setTimeout(r, 1500));

    // Check for full authenticated mode first
    const loggedIn = await this.isLoggedIn();
    if (loggedIn) {
      this.mode = 'auth';
      this.ready = true;
      console.log('[ChatGPT] Logged in — full authenticated mode');
      return;
    }

    // Look for anonymous mode textarea
    let anonTextarea = await this.page.$('#mobile-composer-prompt, textarea[placeholder="Ask ChatGPT"]');

    // Stale cookies can redirect to an unexpected page — clear all cookies and reload
    if (!anonTextarea) {
      console.log('[ChatGPT] Textarea not found, clearing cookies and retrying…');
      await this.page.evaluate(() => {
        document.cookie.split(';').forEach(c => {
          document.cookie = c.replace(/^ +/, '').replace(/=.*/, '=;expires=' + new Date().toUTCString() + ';path=/');
        });
      });
      try {
        const client = await this.page.target().createCDPSession();
        await client.send('Network.clearBrowserCookies');
      } catch {}
      await this.page.goto(this.url, { waitUntil: 'networkidle0', timeout: 30000 });
      await new Promise(r => setTimeout(r, 1500));
      anonTextarea = await this.page.$('#mobile-composer-prompt, textarea[placeholder="Ask ChatGPT"]');
    }

    if (anonTextarea) {
      this.mode = 'anon';
      this.ready = true;
      console.log('[ChatGPT] Anonymous mode — no login needed');
    } else {
      this.ready = false;
      console.log('[ChatGPT] Not ready — could not find input at', this.page.url());
    }
  }

  async isLoggedIn() {
    try {
      await this.page.waitForSelector('#prompt-textarea', { timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  }

  async sendMessage(message) {
    if (!this.ready) throw new Error('ChatGPT not ready');
    return this.mode === 'auth'
      ? this._sendAuth(message)
      : this._sendAnon(message);
  }

  // ── Authenticated mode ────────────────────────────────────────────────────

  async _sendAuth(message) {
    await this.page.goto(`${this.url}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await this.page.waitForSelector('#prompt-textarea', { timeout: 15000 });
    await this.page.click('#prompt-textarea');
    await this.page.type('#prompt-textarea', message, { delay: 10 });

    await this.page.waitForSelector('[data-testid="send-button"]', { timeout: 5000 });
    await this.page.click('[data-testid="send-button"]');

    return this._waitForAuthResponse();
  }

  async _waitForAuthResponse(timeout = 90000) {
    await this.page.waitForSelector('[data-testid="stop-button"]', { timeout: 15000 }).catch(() => {});
    await this.page.waitForFunction(
      () => !document.querySelector('[data-testid="stop-button"]'),
      { timeout }
    );
    await new Promise(r => setTimeout(r, 500));

    const response = await this.page.evaluate(() => {
      const msgs = document.querySelectorAll('[data-message-author-role="assistant"]');
      if (!msgs.length) return null;
      return window._domToMd(msgs[msgs.length - 1]);
    });

    if (!response) throw new Error('Could not extract ChatGPT response');
    return response;
  }

  // ── Anonymous mode ────────────────────────────────────────────────────────

  async _sendAnon(message) {
    // Use networkidle0 so SPA client-side navigations settle before we interact
    await this.page.goto(this.url, { waitUntil: 'networkidle0', timeout: 30000 });
    await new Promise(r => setTimeout(r, 800));

    // Dismiss any overlay — use evaluate (no stored handles)
    await this.page.evaluate(() => {
      const btns = [...document.querySelectorAll('button')];
      const dismiss = btns.find(b =>
        /^(continue|dismiss|close|got it)$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim())
      );
      if (dismiss) dismiss.click();
    }).catch(() => {});
    await new Promise(r => setTimeout(r, 300));

    // Wait for textarea to exist — just for readiness, do NOT store the handle
    await this.page.waitForSelector(
      '#mobile-composer-prompt, textarea[placeholder="Ask ChatGPT"]',
      { timeout: 15000 }
    );

    // Snapshot assistant message count before sending
    const prevCount = await this.page.evaluate(() =>
      document.querySelectorAll('[data-message-role="assistant"]').length
    );

    // Set value + dispatch events entirely inside evaluate — no stale handles
    await this.page.evaluate((msg) => {
      const el = document.querySelector('#mobile-composer-prompt, textarea[placeholder="Ask ChatGPT"]');
      if (!el) return;
      el.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(el, msg);
      el.dispatchEvent(new Event('input',  { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, message);

    await new Promise(r => setTimeout(r, 400));

    // Click send button — also inside evaluate
    const clicked = await this.page.evaluate(() => {
      const send = [...document.querySelectorAll('button')].find(b =>
        (b.getAttribute('aria-label') || '').toLowerCase().includes('send')
      );
      if (send && !send.disabled) { send.click(); return true; }
      return false;
    });
    if (!clicked) await this.page.keyboard.press('Enter');

    return this._waitForAnonResponse(prevCount);
  }

  async _waitForAnonResponse(prevCount, timeout = 90000) {
    const deadline = Date.now() + timeout;

    // Wait for a new assistant message element to appear (up to 30s)
    await this.page.waitForFunction(
      (count) => document.querySelectorAll('[data-message-role="assistant"]').length > count,
      { timeout: 30000 },
      prevCount
    ).catch(() => {});

    // Poll until text length stops growing (streaming finished)
    let prevLen = 0, stable = 0;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 700));
      const len = await this.page.evaluate(() => {
        const msgs = document.querySelectorAll('[data-message-role="assistant"]');
        return msgs.length ? msgs[msgs.length - 1].innerText.length : 0;
      }).catch(() => 0);
      if (len > 0 && len === prevLen) {
        if (++stable >= 3) break;
      } else {
        stable = 0;
        prevLen = len;
      }
    }

    const response = await this.page.evaluate(() => {
      const msgs = document.querySelectorAll('[data-message-role="assistant"]');
      if (!msgs.length) return null;
      return window._domToMd(msgs[msgs.length - 1]);
    }).catch(() => null);

    if (!response) throw new Error('Could not extract ChatGPT response');
    return response;
  }
}

module.exports = ChatGPTAdapter;
