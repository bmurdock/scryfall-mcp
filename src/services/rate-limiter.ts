import { RATE_LIMIT_CONFIG, RateLimitError } from '../types/mcp-types.js';
import { EnvValidators } from '../utils/env-parser.js';

export function parseRetryAfterSeconds(value?: string, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isSafeInteger(seconds) ? seconds : undefined;
  }
  if (!/^[A-Za-z]+[, ]/.test(trimmed)) return undefined;
  const timestamp = Date.parse(trimmed);
  return Number.isFinite(timestamp) ? Math.max(0, Math.ceil((timestamp - now) / 1000)) : undefined;
}

interface QueuedRequest extends RateLimiterExecuteOptions {
  run: () => Promise<unknown>;
  resolve: (value?: unknown) => void;
  reject: (error: Error) => void;
  timestamp: number;
  settled: boolean;
  cleanup?: () => void;
}

export interface RateLimiterExecuteOptions {
  skipDuringCooldown?: boolean;
  minIntervalMs?: number;
  signal?: AbortSignal;
}

/**
 * Rate limiter that enforces minimum intervals between API calls
 * Implements queue-based system with exponential backoff for errors
 */
export class RateLimiter {
  private queue: QueuedRequest[] = [];
  private lastRequestTime = 0;
  private lastDispatch = -Infinity;
  private processing = false;
  private consecutiveErrors = 0;
  private readonly maxQueueSize: number;
  private activeTimeouts = new Set<NodeJS.Timeout>();
  private activeRequest: QueuedRequest | null = null;
  private activeSleepReject: ((error: Error) => void) | null = null;
  private resetGeneration = 0;
  private nextAllowedRequestTime = 0;
  private circuitOpenedAt: number | null = null;

  constructor(
    private minInterval: number = EnvValidators.rateLimitMs(process.env.RATE_LIMIT_MS),
    private maxRetries: number = RATE_LIMIT_CONFIG.maxRetries,
    private backoffMultiplier: number = RATE_LIMIT_CONFIG.backoffMultiplier,
    private maxBackoffMs: number = RATE_LIMIT_CONFIG.maxBackoffMs
  ) {
    this.maxQueueSize = EnvValidators.rateLimitQueueMax(process.env.RATE_LIMIT_QUEUE_MAX);
  }

  /**
   * Queues an operation so rate limiting and request completion stay serialized
   */
  async execute<T>(operation: () => Promise<T>, options: RateLimiterExecuteOptions = {}): Promise<T> {
    options.signal?.throwIfAborted();
    const remaining = this.nextAllowedRequestTime - Date.now();
    if (options.skipDuringCooldown && remaining > 0) {
      throw new RateLimitError('Rate limit exceeded', Math.ceil(remaining / 1000));
    }
    return new Promise<T>((resolve, reject) => {
      if (this.queue.length >= this.maxQueueSize) {
        return reject(new RateLimitError('Queue capacity exceeded'));
      }
      const request: QueuedRequest = {
        run: operation as () => Promise<unknown>,
        resolve: (value) => resolve(value as T),
        reject,
        timestamp: Date.now(),
        settled: false,
        skipDuringCooldown: options.skipDuringCooldown,
        minIntervalMs: options.minIntervalMs,
        signal: options.signal,
      };
      const abort = () => {
        const index = this.queue.indexOf(request);
        if (index < 0) return; // Active work observes the signal in sleep/fetch.
        this.queue.splice(index, 1);
        this.rejectRequest(request, options.signal!.reason);
      };
      options.signal?.addEventListener('abort', abort, { once: true });
      request.cleanup = () => options.signal?.removeEventListener('abort', abort);
      this.queue.push(request);

      if (!this.processing) {
        void this.processQueue();
      }
    });
  }

  /**
   * Processes the request queue with rate limiting
   */
  private async processQueue(): Promise<void> {
    // Use atomic check-and-set to prevent race conditions
    if (this.processing) {
      return;
    }

    this.processing = true;
    const generation = this.resetGeneration;

    try {
      while (this.queue.length > 0 && generation === this.resetGeneration) {
        const request = this.queue.shift()!;
        this.activeRequest = request;

        try {
          request.signal?.throwIfAborted();
          await this.enforceRateLimit(request.minIntervalMs, request.signal);
          request.signal?.throwIfAborted();
          const result = await this.dispatch(request);
          request.signal?.throwIfAborted();
          this.resolveRequest(request, result);
        } catch (error) {
          this.rejectRequest(
            request,
            error instanceof Error ? error : new Error('Unknown rate limit error')
          );
        } finally {
          if (this.activeRequest === request) {
            this.activeRequest = null;
          }
        }
      }
    } finally {
      this.processing = false;

      if (this.queue.length > 0) {
        void this.processQueue();
      }
    }
  }

  /**
   * Waits for rate limit clearance before proceeding
   */
  async waitForClearance(): Promise<void> {
    await this.execute(async () => undefined);
  }

  private dispatch(request: QueuedRequest): Promise<unknown> {
    try {
      return request.run();
    } finally {
      // The client starts fetch synchronously. Include setup in the first dispatch
      // without waiting for the response or restoring state cleared by reset().
      if (this.activeRequest === request) {
        this.lastDispatch = performance.now();
        this.lastRequestTime = Date.now();
      }
    }
  }

  private async enforceRateLimit(requestMinInterval?: number, signal?: AbortSignal): Promise<void> {
    const now = performance.now();
    const effectiveMinInterval = Math.max(this.minInterval, requestMinInterval ?? 0);
    const retryDelay = Math.max(0, this.nextAllowedRequestTime - Date.now());
    let deadline = Math.max(this.lastDispatch + effectiveMinInterval, now + retryDelay);

    if (this.consecutiveErrors > 0) {
      const backoffDelay = Math.min(
        effectiveMinInterval * Math.pow(this.backoffMultiplier, this.consecutiveErrors),
        this.maxBackoffMs
      );
      deadline = Math.max(deadline, now + backoffDelay);
    }

    // Timers can wake early. Recheck the same deadline without repeating backoff.
    let remaining = deadline - performance.now();
    while (remaining > 0) {
      await this.sleep(Math.ceil(remaining), signal);
      remaining = deadline - performance.now();
    }
  }

  /**
   * Records an error for backoff calculation
   */
  recordError(status?: number): void {
    if (status !== undefined && status !== 429 && status < 500) {
      return;
    }

    this.consecutiveErrors++;
    if (this.consecutiveErrors >= this.maxRetries) {
      this.circuitOpenedAt = Date.now();
    }
  }

  /**
   * Records a successful request
   */
  recordSuccess(): void {
    this.consecutiveErrors = 0;
    this.circuitOpenedAt = null;
  }

  /**
   * Gets the current backoff delay
   */
  getCurrentBackoffDelay(): number {
    if (this.consecutiveErrors === 0) {
      return 0;
    }
    
    return Math.min(
      this.minInterval * Math.pow(this.backoffMultiplier, this.consecutiveErrors),
      this.maxBackoffMs
    );
  }

  /**
   * Checks if we should retry based on error count
   */
  shouldRetry(): boolean {
    return this.consecutiveErrors < this.maxRetries;
  }

  /**
   * Gets queue status for monitoring
   */
  getStatus(): {
    queueLength: number;
    processing: boolean;
    consecutiveErrors: number;
    circuitOpen: boolean;
    currentBackoffDelay: number;
    lastRequestTime: number;
    nextAllowedRequestTime: number;
  } {
    return {
      queueLength: this.queue.length,
      processing: this.processing,
      consecutiveErrors: this.consecutiveErrors,
      circuitOpen: this.isCircuitOpen(),
      currentBackoffDelay: this.getCurrentBackoffDelay(),
      lastRequestTime: this.lastRequestTime,
      nextAllowedRequestTime: this.nextAllowedRequestTime
    };
  }

  /**
   * Clears the queue and resets state
   */
  reset(): void {
    // Clear all active timeouts to prevent memory leaks
    for (const timeout of this.activeTimeouts) {
      clearTimeout(timeout);
    }
    this.activeTimeouts.clear();

    this.resetGeneration++;
    const resetError = new RateLimitError('Rate limiter was reset');

    if (this.activeSleepReject) {
      this.activeSleepReject(resetError);
      this.activeSleepReject = null;
    }

    if (this.activeRequest) {
      this.rejectRequest(this.activeRequest, resetError);
      this.activeRequest = null;
    }

    // Reject all pending requests
    while (this.queue.length > 0) {
      const request = this.queue.shift()!;
      this.rejectRequest(request, resetError);
    }

    this.consecutiveErrors = 0;
    this.lastRequestTime = 0;
    this.lastDispatch = -Infinity;
    this.nextAllowedRequestTime = 0;
    this.circuitOpenedAt = null;
  }

  /**
   * Utility method for sleeping with timeout tracking
   */
  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        signal?.removeEventListener('abort', abort);
        this.activeTimeouts.delete(timeout);
        if (this.activeSleepReject === activeReject) {
          this.activeSleepReject = null;
        }
        resolve();
      }, ms);
      this.activeTimeouts.add(timeout);

      const activeReject = (error: Error) => {
        clearTimeout(timeout);
        this.activeTimeouts.delete(timeout);
        signal?.removeEventListener('abort', abort);
        if (this.activeSleepReject === activeReject) this.activeSleepReject = null;
        reject(error);
      };

      const abort = () => activeReject(signal!.reason);
      signal?.addEventListener('abort', abort, { once: true });

      this.activeSleepReject = activeReject;
    });
  }

  private resolveRequest(request: QueuedRequest, value?: unknown): void {
    if (request.settled) {
      return;
    }
    request.settled = true;
    request.cleanup?.();
    request.resolve(value);
  }

  private rejectRequest(request: QueuedRequest, error: Error): void {
    if (request.settled) {
      return;
    }
    request.settled = true;
    request.cleanup?.();
    request.reject(error);
  }

  /**
   * Handles 429 responses with Retry-After header
   */
  handleRateLimitResponse(retryAfter?: string): number {
    if (this.consecutiveErrors === 0) {
      this.recordError(429);
    }

    // Scryfall restricts access for 30 seconds after a 429, including
    // responses without a usable Retry-After. Apply it across endpoints.
    const now = Date.now();
    const retrySeconds = Math.max(30, parseRetryAfterSeconds(retryAfter, now) ?? 0);
    const delay = Math.max(this.getCurrentBackoffDelay(), retrySeconds * 1000);
    this.nextAllowedRequestTime = Math.max(this.nextAllowedRequestTime, now + delay);
    const seconds = Math.ceil((this.nextAllowedRequestTime - now) / 1000);
    // Optional requests may already be waiting behind the request that received the 429.
    this.queue = this.queue.filter(request => {
      if (!request.skipDuringCooldown) return true;
      this.rejectRequest(request, new RateLimitError('Rate limit exceeded', seconds));
      return false;
    });
    return seconds;
  }

  /**
   * Creates a circuit breaker pattern for API failures
   */
  isCircuitOpen(): boolean {
    if (this.consecutiveErrors < this.maxRetries) {
      return false;
    }

    if (this.circuitOpenedAt === null) {
      this.circuitOpenedAt = Date.now();
    }

    return Date.now() - this.circuitOpenedAt < this.maxBackoffMs;
  }

  /**
   * Gets estimated wait time for next request
   */
  getEstimatedWaitTime(): number {
    const now = Date.now();
    const baseDelay = Math.max(0, Math.ceil(this.lastDispatch + this.minInterval - performance.now()));
    const backoffDelay = this.getCurrentBackoffDelay();
    const throttleDelay = Math.max(0, this.nextAllowedRequestTime - now);
    
    return Math.max(baseDelay, backoffDelay, throttleDelay);
  }
}
