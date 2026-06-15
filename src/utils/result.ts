import type { SDKResult } from '../types';

export enum ErrorCode {
  INVALID_PARAMS = 'INVALID_PARAMS',
  NOT_FOUND = 'NOT_FOUND',
  STATUS_CONFLICT = 'STATUS_CONFLICT',
  PERMISSION_DENIED = 'PERMISSION_DENIED',
  DEADLINE_EXCEEDED = 'DEADLINE_EXCEEDED',
  RESUBMIT_LIMIT_EXCEEDED = 'RESUBMIT_LIMIT_EXCEEDED',
  REVIEWER_UNAVAILABLE = 'REVIEWER_UNAVAILABLE',
  INVALID_SCORE = 'INVALID_SCORE',
  ATTACHMENT_TOO_LARGE = 'ATTACHMENT_TOO_LARGE',
  STORAGE_ERROR = 'STORAGE_ERROR',
  CALLBACK_TIMEOUT = 'CALLBACK_TIMEOUT',
  INTERNAL_ERROR = 'INTERNAL_ERROR',
}

export class SDKError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'SDKError';
    this.code = code;
    this.details = details;
  }
}

export function ok<T>(data: T): SDKResult<T> {
  return { success: true, data };
}

export function fail<T = unknown>(
  code: ErrorCode,
  message: string,
  details?: unknown
): SDKResult<T> {
  return {
    success: false,
    error: { code, message, details },
  };
}

export function wrapException<T>(
  fn: () => T | Promise<T>,
  defaultMessage = 'Operation failed'
): SDKResult<T> | Promise<SDKResult<T>> {
  try {
    const result = fn();
    if (result instanceof Promise) {
      return result.then(ok).catch((err) => handleError(err, defaultMessage));
    }
    return ok(result);
  } catch (err) {
    return handleError(err, defaultMessage);
  }
}

function handleError<T>(err: unknown, defaultMessage: string): SDKResult<T> {
  if (err instanceof SDKError) {
    return fail(err.code, err.message, err.details);
  }
  if (err instanceof Error) {
    return fail(ErrorCode.INTERNAL_ERROR, err.message || defaultMessage);
  }
  return fail(ErrorCode.INTERNAL_ERROR, defaultMessage);
}

export function throwIf(
  condition: boolean,
  code: ErrorCode,
  message: string,
  details?: unknown
): void {
  if (condition) {
    throw new SDKError(code, message, details);
  }
}

export function requireDefined<T>(
  value: T | undefined | null,
  code: ErrorCode,
  message: string
): T {
  if (value === undefined || value === null) {
    throw new SDKError(code, message);
  }
  return value;
}
