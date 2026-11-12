type Listener = (event: { target: { getAttribute(name: string): string | null } }) => void | Promise<void>;

export class FakeRoot {
  innerHTML = "";
  private clickListener: Listener | null = null;

  addEventListener(type: string, listener: Listener): void {
    if (type === "click") this.clickListener = listener;
  }

  async click(action: string): Promise<void> {
    if (!this.clickListener) return;
    await this.clickListener({
      target: {
        getAttribute(name: string) {
          return name === "data-action" ? action : null;
        },
      },
    });
  }
}
