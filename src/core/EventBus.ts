import type {
  CallbackEvent,
  CallbackHandler,
  CallbackEventType,
  SDKConfig,
} from '../types';
import { SDKError, ErrorCode } from '../utils/result';

export class EventBus {
  private handlers: Map<CallbackEventType, Set<CallbackHandler>> = new Map();
  private allHandlers: Set<CallbackHandler> = new Set();
  private timeoutMs: number;

  constructor(config: SDKConfig = {}) {
    this.timeoutMs = config.callbackTimeoutMs ?? 5000;
  }

  on(type: CallbackEventType, handler: CallbackHandler): void {
    if (!this.handlers.has(type)) {
      this.handlers.set(type, new Set());
    }
    this.handlers.get(type)!.add(handler);
  }

  onAll(handler: CallbackHandler): void {
    this.allHandlers.add(handler);
  }

  off(type: CallbackEventType, handler: CallbackHandler): void {
    this.handlers.get(type)?.delete(handler);
  }

  offAll(handler: CallbackHandler): void {
    this.allHandlers.delete(handler);
  }

  async emit(event: CallbackEvent): Promise<void> {
    const specificHandlers = this.handlers.get(event.type) ?? new Set();
    const allHandlersList = Array.from(this.allHandlers);
    const allHandlers = [...specificHandlers, ...allHandlersList];

    await Promise.all(
      allHandlers.map((handler) => this.executeHandler(handler, event))
    );
  }

  private async executeHandler(
    handler: CallbackHandler,
    event: CallbackEvent
  ): Promise<void> {
    const timeout = new Promise<never>((_, reject) => {
      setTimeout(() => {
        reject(
          new SDKError(
            ErrorCode.CALLBACK_TIMEOUT,
            `Callback handler timed out after ${this.timeoutMs}ms`
          )
        );
      }, this.timeoutMs);
    });

    try {
      await Promise.race([Promise.resolve(handler(event)), timeout]);
    } catch (err) {
      console.warn('[HomeworkReviewSDK] Callback handler failed:', err);
    }
  }
}
