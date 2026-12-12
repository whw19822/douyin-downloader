// Keep the browser, page cursor and accumulated results on the same async stack.
export class DiscoveryControl {
  private gate?: Promise<void>;
  private release?: () => void;
  private pausedAt = 0;
  private pausedMs = 0;
  private cancelled = false;
  private expiry?: NodeJS.Timeout;

  now() {
    return (this.gate ? this.pausedAt : Date.now()) - this.pausedMs;
  }

  pause() {
    if (this.gate || this.cancelled) return;
    this.pausedAt = Date.now();
    this.gate = new Promise<void>((resolve) => { this.release = resolve; });
    // A closed tab must not leave a paused Chromium instance alive forever.
    this.expiry = setTimeout(() => this.cancel(), 15 * 60_000).unref();
  }

  heartbeat() {
    this.expiry?.refresh();
  }

  resume() {
    if (!this.gate) return;
    clearTimeout(this.expiry);
    this.expiry = undefined;
    this.pausedMs += Date.now() - this.pausedAt;
    this.gate = undefined;
    this.release?.();
    this.release = undefined;
  }

  cancel() {
    this.cancelled = true;
    this.resume();
  }

  async wait() {
    while (this.gate) await this.gate;
    if (this.cancelled) throw new Error('解析已取消');
  }
}
