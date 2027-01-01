// Own one foreground search. A hung worker cannot prevent cancellation from
// settling the caller, and late replies never affect a replacement search.
export class SearchWatchdog {
  private cancelJob?: () => void;

  constructor(private stop: () => void, private restart: () => void) {}

  cancel(): void {
    if (!this.cancelJob) return;
    this.cancelJob();
    this.stop();
  }

  recover(): void {
    if (this.cancelJob) this.cancel();
    else this.stop();
    this.restart();
  }

  run<T>(search: () => Promise<T>): Promise<T | null> {
    this.cancel();
    return new Promise(resolve => {
      const finish = (value: T | null) => {
        if (this.cancelJob !== cancel) return;
        clearTimeout(timer);
        this.cancelJob = undefined;
        resolve(value);
      };
      const cancel = () => finish(null);
      this.cancelJob = cancel;
      let timer = setTimeout(() => this.recover(), 8000);
      const failed = () => {
        if (this.cancelJob !== cancel) return;
        // UCI can report its own timeout first. Bound retries on repeated failures.
        clearTimeout(timer);
        timer = setTimeout(() => this.recover(), 500);
      };
      try { search().then(finish, failed); } catch { failed(); }
    });
  }
}
