class BaseAdapter {
  constructor(name) {
    this.name = name;
    this.page = null;
    this.ready = false;
    this.requiresBrowser = true; // set false for pure HTTP adapters
  }

  async init(context) {
    throw new Error(`${this.name}: init() not implemented`);
  }

  async sendMessage(message) {
    throw new Error(`${this.name}: sendMessage() not implemented`);
  }

  async isLoggedIn() {
    return this.ready;
  }
}

module.exports = BaseAdapter;
