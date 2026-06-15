import type { SDKResult } from '../types';

export enum ErrorCode {
  INVALID_PARAMS = 'INVALID_PARAMS',
  NOT_FOUND = 'NOT_FOUND',
  STATUS_CONFLICT = 'STATUS_CONFLICT',
  PERMISSION_DENIED = 'PERMISSION_DENIED',
  PERMISSION_NOT_REVIEWER = 'PERMISSION_NOT_REVIEWER',
  PERMISSION_NOT_ASSIGNED_REVIEWER = 'PERMISSION_NOT_ASSIGNED_REVIEWER',
  PERMISSION_NOT_STUDENT = 'PERMISSION_NOT_STUDENT',
  PERMISSION_NOT_ADMIN = 'PERMISSION_NOT_ADMIN',
  PERMISSION_OPERATOR_MISMATCH = 'PERMISSION_OPERATOR_MISMATCH',
  DEADLINE_EXCEEDED = 'DEADLINE_EXCEEDED',
  RESUBMIT_LIMIT_EXCEEDED = 'RESUBMIT_LIMIT_EXCEEDED',
  REVIEWER_UNAVAILABLE = 'REVIEWER_UNAVAILABLE',
  REVIEWER_DISABLED = 'REVIEWER_DISABLED',
  REVIEWER_CAPACITY_FULL = 'REVIEWER_CAPACITY_FULL',
  INVALID_SCORE = 'INVALID_SCORE',
  ATTACHMENT_TOO_LARGE = 'ATTACHMENT_TOO_LARGE',
  STORAGE_ERROR = 'STORAGE_ERROR',
  CALLBACK_TIMEOUT = 'CALLBACK_TIMEOUT',
  WEBHOOK_SIGN_ERROR = 'WEBHOOK_SIGN_ERROR',
  WEBHOOK_DELIVERY_FAILED = 'WEBHOOK_DELIVERY_FAILED',
  INTERNAL_ERROR = 'INTERNAL_ERROR',
}

export interface ErrorMeta {
  message: string;
  suggestion: string;
  httpStatus: number;
}

export const ERROR_META: Record<ErrorCode, ErrorMeta> = {
  [ErrorCode.INVALID_PARAMS]: {
    message: '请求参数不合法',
    suggestion: '请检查必填字段是否完整、数据类型和格式是否符合要求',
    httpStatus: 400,
  },
  [ErrorCode.NOT_FOUND]: {
    message: '未找到对应记录',
    suggestion: '请确认作业/批次/点评人 ID 是否正确，或记录是否已被删除',
    httpStatus: 404,
  },
  [ErrorCode.STATUS_CONFLICT]: {
    message: '当前状态不允许执行此操作',
    suggestion: '请刷新页面查看最新状态后重试，或联系管理员核实流程',
    httpStatus: 409,
  },
  [ErrorCode.PERMISSION_DENIED]: {
    message: '没有执行此操作的权限',
    suggestion: '请使用具备相应角色的账号登录，或联系管理员授予权限',
    httpStatus: 403,
  },
  [ErrorCode.PERMISSION_NOT_REVIEWER]: {
    message: '当前操作人不是点评人身份',
    suggestion: '点评作业需要使用点评人或管理员账号，当前账号身份为学员',
    httpStatus: 403,
  },
  [ErrorCode.PERMISSION_NOT_ASSIGNED_REVIEWER]: {
    message: '您不是这份作业被分配的点评人',
    suggestion: '每份作业只能由已分配的点评老师处理，如需代处理请联系管理员',
    httpStatus: 403,
  },
  [ErrorCode.PERMISSION_NOT_STUDENT]: {
    message: '当前操作人不是作业所属学员',
    suggestion: '学员端操作（如查看已读、重交）仅作业本人可执行',
    httpStatus: 403,
  },
  [ErrorCode.PERMISSION_NOT_ADMIN]: {
    message: '该操作仅管理员可执行',
    suggestion: '请使用管理员账号操作，或联系平台管理员处理',
    httpStatus: 403,
  },
  [ErrorCode.PERMISSION_OPERATOR_MISMATCH]: {
    message: '操作人身份与请求声明不一致',
    suggestion: '请不要使用他人 ID 冒充操作，使用自己的账号重新发起请求',
    httpStatus: 403,
  },
  [ErrorCode.DEADLINE_EXCEEDED]: {
    message: '已超过作业截止时间',
    suggestion: '可联系授课老师申请延期，或关注是否还有其他补交通道',
    httpStatus: 410,
  },
  [ErrorCode.RESUBMIT_LIMIT_EXCEEDED]: {
    message: '已达到最大退回重交次数',
    suggestion: '本次作业无法再次提交，如有异议请联系管理员或助教处理',
    httpStatus: 409,
  },
  [ErrorCode.REVIEWER_UNAVAILABLE]: {
    message: '暂无可用的点评人',
    suggestion: '请稍后重试，或联系管理员补充点评人名额',
    httpStatus: 503,
  },
  [ErrorCode.REVIEWER_DISABLED]: {
    message: '该点评人账号已被停用',
    suggestion: '请选择其他可用的点评人，或联系管理员启用该账号',
    httpStatus: 400,
  },
  [ErrorCode.REVIEWER_CAPACITY_FULL]: {
    message: '该点评人当前负载已满',
    suggestion: '请选择负载较低的点评人，或稍后待该点评人处理完后再分配',
    httpStatus: 409,
  },
  [ErrorCode.INVALID_SCORE]: {
    message: '评分数据不合法',
    suggestion: '请检查各评分项分数是否在规定范围内、必填项是否都已打分',
    httpStatus: 400,
  },
  [ErrorCode.ATTACHMENT_TOO_LARGE]: {
    message: '附件大小超过限制',
    suggestion: '请压缩文件或拆分为多个附件后重新上传',
    httpStatus: 413,
  },
  [ErrorCode.STORAGE_ERROR]: {
    message: '数据存储或读取失败',
    suggestion: '请稍后重试，若持续出现请联系技术支持',
    httpStatus: 500,
  },
  [ErrorCode.CALLBACK_TIMEOUT]: {
    message: '回调处理器执行超时',
    suggestion: '请检查业务回调逻辑是否存在阻塞或慢查询，建议异步化处理',
    httpStatus: 504,
  },
  [ErrorCode.WEBHOOK_SIGN_ERROR]: {
    message: 'Webhook 签名校验失败',
    suggestion: '请检查签名密钥是否一致、请求是否被篡改、时钟漂移是否过大',
    httpStatus: 401,
  },
  [ErrorCode.WEBHOOK_DELIVERY_FAILED]: {
    message: 'Webhook 投递失败',
    suggestion: '请检查回调地址是否可公网访问、服务是否正常响应 2xx 状态码',
    httpStatus: 502,
  },
  [ErrorCode.INTERNAL_ERROR]: {
    message: '服务内部异常',
    suggestion: '请稍后重试，若持续出现请联系技术支持并提供 traceId',
    httpStatus: 500,
  },
};

export class SDKError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;
  readonly suggestion: string;
  readonly httpStatus: number;

  constructor(code: ErrorCode, message?: string, details?: unknown, suggestion?: string) {
    const meta = ERROR_META[code] ?? ERROR_META[ErrorCode.INTERNAL_ERROR];
    super(message ?? meta.message);
    this.name = 'SDKError';
    this.code = code;
    this.details = details;
    this.suggestion = suggestion ?? meta.suggestion;
    this.httpStatus = meta.httpStatus;
  }
}

export function ok<T>(data: T): SDKResult<T> {
  return { success: true, data };
}

export function fail<T = unknown>(
  code: ErrorCode,
  message?: string,
  details?: unknown,
  suggestion?: string
): SDKResult<T> {
  const meta = ERROR_META[code] ?? ERROR_META[ErrorCode.INTERNAL_ERROR];
  return {
    success: false,
    error: {
      code,
      message: message ?? meta.message,
      suggestion: suggestion ?? meta.suggestion,
      httpStatus: meta.httpStatus,
      details,
    },
  };
}

export function fromError<T>(err: unknown, fallbackCode = ErrorCode.INTERNAL_ERROR): SDKResult<T> {
  if (err instanceof SDKError) {
    return fail<T>(err.code, err.message, err.details, err.suggestion);
  }
  if (err instanceof Error) {
    return fail<T>(fallbackCode, err.message);
  }
  return fail<T>(fallbackCode);
}

export function wrapException<T>(
  fn: () => T | Promise<T>,
  fallbackCode: ErrorCode = ErrorCode.INTERNAL_ERROR
): Promise<SDKResult<T>> {
  try {
    const result = fn();
    if (result instanceof Promise) {
      return result.then((v) => ok(v)).catch((err) => fromError<T>(err, fallbackCode));
    }
    return Promise.resolve(ok(result));
  } catch (err) {
    return Promise.resolve(fromError<T>(err, fallbackCode));
  }
}

export function throwIf(
  condition: boolean,
  code: ErrorCode,
  message?: string,
  details?: unknown,
  suggestion?: string
): void {
  if (condition) {
    throw new SDKError(code, message, details, suggestion);
  }
}

export function requireDefined<T>(
  value: T | undefined | null,
  code: ErrorCode,
  message?: string,
  suggestion?: string
): T {
  if (value === undefined || value === null) {
    throw new SDKError(code, message, undefined, suggestion);
  }
  return value;
}
