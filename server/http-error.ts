/**
 * Leaf typed HTTP error shared by domain modules and HTTP route adapters.
 *
 * Kept free of server imports so low-level modules (`folder.ts`,
 * `app-config.ts`, `text-decoding.ts`, …) can construct typed HTTP errors
 * without forming dependency cycles with `server/http.ts`.
 */
export interface HttpErrorOptions extends ErrorOptions {
  code?: string;
}

export class HttpError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, options?: string | HttpErrorOptions) {
    const opts = typeof options === 'string' ? { code: options } : options;
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'HttpError';
    this.status = status;
    if (opts?.code !== undefined) this.code = opts.code;
  }
}
