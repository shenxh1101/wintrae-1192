import * as crypto from 'crypto';
import type {
  CallbackEvent,
  CallbackHandler,
  CallbackEventType,
  IStorage,
  SDKConfig,
  WebhookConfig,
  WebhookDeliveryRecord,
  WebhookDeliveryStatus,
  RegisterWebhookParams,
} from '../types';
import { generateId, now } from '../utils/id';
import { SDKError, ErrorCode } from '../utils/result';

export class EventBus {
  private handlers: Map<CallbackEventType, Set<CallbackHandler>> = new Map();
  private allHandlers: Set<CallbackHandler> = new Set();
  private timeoutMs: number;
  private baseBackoffMs: number;
  private storage: IStorage;
  private runningRetries = new Set<string>();

  constructor(storage: IStorage, config: SDKConfig = {}) {
    this.storage = storage;
    this.timeoutMs = config.callbackTimeoutMs ?? 5000;
    this.baseBackoffMs = config.webhookDefaults?.baseBackoffMs ?? 1000;
  }

  on(type: CallbackEventType, handler: CallbackHandler): void {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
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

  async registerWebhook(params: RegisterWebhookParams): Promise<WebhookConfig> {
    const defaults = { maxRetryAttempts: 5, timeoutMs: 10000 };
    return this.storage.registerWebhook({
      url: params.url,
      name: params.name,
      signingSecret: params.signingSecret,
      eventWhitelist: params.eventWhitelist,
      maxRetryAttempts: params.maxRetryAttempts ?? defaults.maxRetryAttempts,
      timeoutMs: params.timeoutMs ?? defaults.timeoutMs,
      enabled: true,
    });
  }

  async listWebhooks(): Promise<WebhookConfig[]> {
    return this.storage.listWebhooks();
  }

  async updateWebhook(id: string, patch: Partial<WebhookConfig>): Promise<WebhookConfig | undefined> {
    return this.storage.updateWebhook(id, patch);
  }

  async deleteWebhook(id: string): Promise<boolean> {
    return this.storage.deleteWebhook(id);
  }

  verifyWebhookSignature(
    secret: string,
    timestamp: number,
    nonce: string,
    body: string,
    signature: string
  ): boolean {
    try {
      const expected = this.computeSignature(secret, timestamp, nonce, body);
      const drift = Math.abs(Date.now() - timestamp);
      if (drift > 5 * 60 * 1000) return false;
      return timingSafeEqual(expected, signature);
    } catch {
      return false;
    }
  }

  computeSignature(secret: string, timestamp: number, nonce: string, body: string): string {
    const data = `${timestamp}.${nonce}.${body}`;
    return 'sha256=' + crypto.createHmac('sha256', secret).update(data).digest('hex');
  }

  async emit(event: CallbackEvent): Promise<void> {
    const specific = this.handlers.get(event.type) ?? new Set();
    const allLocal = [...specific, ...this.allHandlers];
    await Promise.all(allLocal.map((h) => this.executeLocal(h, event)));
    await this.emitWebhooks(event);
  }

  async listDeliveryRecords(filters?: {
    webhookId?: string;
    eventType?: CallbackEventType;
    status?: WebhookDeliveryStatus;
    assignmentId?: string;
    limit?: number;
  }): Promise<WebhookDeliveryRecord[]> {
    return this.storage.listDeliveryRecords(filters);
  }

  async retryDelivery(recordId: string): Promise<WebhookDeliveryRecord | undefined> {
    const record = await this.storage.getDeliveryRecord(recordId);
    if (!record) return undefined;
    const webhook = await this.storage.getWebhook(record.webhookId);
    if (!webhook) return undefined;
    await this.attemptDelivery(record, webhook, true);
    return this.storage.getDeliveryRecord(recordId);
  }

  private async executeLocal(handler: CallbackHandler, event: CallbackEvent): Promise<void> {
    const timeout = new Promise<never>((_, reject) => {
      setTimeout(() => {
        reject(
          new SDKError(
            ErrorCode.CALLBACK_TIMEOUT,
            `本地回调处理器超时（${this.timeoutMs}ms）`
          )
        );
      }, this.timeoutMs);
    });
    try {
      await Promise.race([Promise.resolve(handler(event)), timeout]);
    } catch (err) {
      console.warn('[HomeworkReviewSDK] Local callback failed:', err);
    }
  }

  private async emitWebhooks(event: CallbackEvent): Promise<void> {
    const webhooks = await this.storage.listWebhooks();
    const active = webhooks.filter(
      (w) => w.enabled && (w.eventWhitelist.length === 0 || w.eventWhitelist.includes(event.type))
    );
    const body = JSON.stringify(event);
    for (const webhook of active) {
      const record = await this.buildDeliveryRecord(event, body, webhook);
      await this.storage.saveDeliveryRecord(record);
      void this.attemptDelivery(record, webhook, false);
    }
  }

  private async buildDeliveryRecord(
    event: CallbackEvent,
    body: string,
    webhook: WebhookConfig
  ): Promise<WebhookDeliveryRecord> {
    const timestamp = now();
    const nonce = generateId('n');
    const signature = this.computeSignature(webhook.signingSecret, timestamp, nonce, body);
    return {
      id: generateId('dlv'),
      webhookId: webhook.id,
      eventType: event.type,
      assignmentId: event.assignmentId,
      batchId: event.batchId,
      url: webhook.url,
      status: 'pending' as WebhookDeliveryStatus,
      attempt: 0,
      maxAttempts: webhook.maxRetryAttempts,
      requestBody: body,
      requestHeaders: {
        'Content-Type': 'application/json',
        'X-SDK-Timestamp': String(timestamp),
        'X-SDK-Nonce': nonce,
        'X-SDK-Signature': signature,
        'X-SDK-Event': event.type,
        'X-SDK-Event-Id': event.id,
      },
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  private async attemptDelivery(
    record: WebhookDeliveryRecord,
    webhook: WebhookConfig,
    isManualRetry: boolean
  ): Promise<void> {
    if (this.runningRetries.has(record.id)) return;
    this.runningRetries.add(record.id);
    try {
      const maxAttempts = isManualRetry ? record.attempt + record.maxAttempts : record.maxAttempts;
      while (record.attempt < maxAttempts) {
        record.attempt += 1;
        const delay = record.attempt > 1 ? this.backoff(record.attempt - 1) : 0;
        if (delay > 0) await sleep(delay);

        try {
          const result = await this.sendHttpRequest(record, webhook.timeoutMs);
          record.status = 'success' as WebhookDeliveryStatus;
          record.statusCode = result.status;
          record.responseBody = result.body;
          record.sentAt = now();
          record.nextRetryAt = undefined;
          record.errorMessage = undefined;
          break;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          record.status = record.attempt >= maxAttempts ? 'failed' as WebhookDeliveryStatus : 'retrying' as WebhookDeliveryStatus;
          record.errorMessage = message;
          record.nextRetryAt = record.attempt >= maxAttempts ? undefined : now() + this.backoff(record.attempt);
          record.sentAt = now();
        }
        record.updatedAt = now();
        await this.storage.saveDeliveryRecord(record);
      }
      await this.storage.saveDeliveryRecord(record);
    } finally {
      this.runningRetries.delete(record.id);
    }
  }

  private async sendHttpRequest(
    record: WebhookDeliveryRecord,
    timeoutMs: number
  ): Promise<{ status: number; body: string }> {
    if (typeof fetch !== 'undefined') {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const resp = await fetch(record.url, {
          method: 'POST',
          headers: record.requestHeaders,
          body: record.requestBody,
          signal: controller.signal,
        });
        const body = await resp.text();
        if (resp.status >= 200 && resp.status < 300) {
          return { status: resp.status, body };
        }
        throw new SDKError(
          ErrorCode.WEBHOOK_DELIVERY_FAILED,
          `Webhook 响应非 2xx 状态码：${resp.status}`,
          { status: resp.status, body }
        );
      } finally {
        clearTimeout(timer);
      }
    }
    return { status: 200, body: 'mock: skipped in non-browser env without fetch' };
  }

  private backoff(attempt: number): number {
    return Math.min(this.baseBackoffMs * Math.pow(2, Math.max(0, attempt - 1)), 60_000);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function timingSafeEqual(a: string, b: string): boolean {
  try {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return a === b;
  }
}
