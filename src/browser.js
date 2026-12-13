const puppeteer = require('puppeteer-core');
const path = require('path');
const fs = require('fs');
const os = require('os');

const SESSIONS_DIR = path.join(__dirname, '..', 'sessions');
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-blink-features=AutomationControlled',
  '--disable-infobars',
  '--window-size=1280,720',
];

class BrowserManager {
  constructor() {
    this.browser = null;
    this.contexts = {};      // platform → BrowserContext
    this.loginBrowsers = {}; // platform → { browser, page }
  }

  async init() {
    this.browser = await puppeteer.launch({
      executablePath: CHROME_PATH,
      headless: process.env.HEADLESS !== 'false',
      args: LAUNCH_ARGS,
      defaultViewport: { width: 1280, height: 720 },
    });
    console.log('[Browser] Chrome launched');
  }

  async getContext(platform) {
    if (this.contexts[platform]) return this.contexts[platform];

    const context = await this.browser.createBrowserContext();
    const sessionFile = path.join(SESSIONS_DIR, `${platform}.json`);

    if (fs.existsSync(sessionFile)) {
      try {
        const { cookies } = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
        context._savedCookies = cookies || [];
      } catch {}
    }

    this.contexts[platform] = context;
    return context;
  }

  // Opens a VISIBLE browser window so the user can login manually
  async startLoginBrowser(platform, url) {
    // Close any existing login browser for this platform
    if (this.loginBrowsers[platform]) {
      await this.loginBrowsers[platform].browser.close().catch(() => {});
    }

    // Each login browser gets its own temp profile so it never conflicts
    // with the headless browser instance that is already running
    const userDataDir = path.join(os.tmpdir(), `ai-bridge-login-${platform}`);
    fs.mkdirSync(userDataDir, { recursive: true });

    const loginBrowser = await puppeteer.launch({
      executablePath: CHROME_PATH,
      headless: false,
      userDataDir,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--no-first-run',
        '--no-default-browser-check',
        '--start-maximized',
      ],
      defaultViewport: null,
      ignoreDefaultArgs: ['--enable-automation'],
    });

    const page = await loginBrowser.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.bringToFront();

    this.loginBrowsers[platform] = { browser: loginBrowser, page };
    console.log(`[Browser] Login browser opened for ${platform}`);
  }

  // Saves cookies from the login browser → sessions file, then applies to main adapter page
  async saveLoginSession(platform, adapterPage) {
    const session = this.loginBrowsers[platform];
    if (!session) throw new Error(`No login browser open for "${platform}"`);

    const cookies = await session.page.cookies();
    const sessionFile = path.join(SESSIONS_DIR, `${platform}.json`);
    fs.writeFileSync(sessionFile, JSON.stringify({ cookies }, null, 2));
    console.log(`[Browser] Session saved for ${platform} (${cookies.length} cookies)`);

    // Apply the new cookies to the main adapter's page so it's immediately usable
    if (adapterPage && cookies.length) {
      await adapterPage.setCookie(...cookies);
    }

    // Close the login browser
    await session.browser.close().catch(() => {});
    delete this.loginBrowsers[platform];

    return cookies;
  }

  async saveSession(platform, page) {
    if (!page) return;
    const cookies = await page.cookies();
    const sessionFile = path.join(SESSIONS_DIR, `${platform}.json`);
    fs.writeFileSync(sessionFile, JSON.stringify({ cookies }, null, 2));
    console.log(`[Browser] Session saved for ${platform}`);
  }

  async close() {
    for (const { browser } of Object.values(this.loginBrowsers)) {
      await browser.close().catch(() => {});
    }
    if (this.browser) await this.browser.close();
  }
}

module.exports = new BrowserManager();
