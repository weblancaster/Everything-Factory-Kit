export class EfkError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly remediation: string,
    readonly exitCode = 1,
  ) {
    super(message);
    this.name = "EfkError";
  }
  toJSON() {
    return { error_code: this.code, message: this.message, remediation: this.remediation };
  }
}
