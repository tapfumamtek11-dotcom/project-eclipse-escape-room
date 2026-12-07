import { config } from '../config.js';

export class ValidationError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'ValidationError';
    this.status = status;
  }
}

export function assertNonEmptyString(val, field, maxLen = 200) {
  if (typeof val !== 'string') {
    throw new ValidationError(`${field} must be a string`);
  }
  const trimmed = val.trim();
  if (!trimmed) {
    throw new ValidationError(`${field} cannot be empty`);
  }
  if (trimmed.length > maxLen) {
    throw new ValidationError(`${field} exceeds maximum length of ${maxLen}`);
  }
  return trimmed;
}

export function validateCreateSession(body) {
  if (!body || typeof body !== 'object') {
    throw new ValidationError('Request body must be a JSON object');
  }
  const topicId = body.topicId ? assertNonEmptyString(body.topicId, 'topicId', 64) : 'great-zimbabwe';
  const playerName = body.playerName
    ? assertNonEmptyString(body.playerName, 'playerName', 40)
    : 'Explorer';
  return { topicId, playerName };
}

export function validateActionRequest(body) {
  if (!body || typeof body !== 'object') {
    throw new ValidationError('Request body must be a JSON object');
  }
  const input = assertNonEmptyString(body.input, 'input', config.maxInputLength);
  let idempotencyKey = null;
  if (body.idempotencyKey !== undefined && body.idempotencyKey !== null) {
    idempotencyKey = assertNonEmptyString(String(body.idempotencyKey), 'idempotencyKey', 128);
  }
  return { input, idempotencyKey };
}

export function validateResetRequest(body) {
  if (!body || typeof body !== 'object' || body.confirm !== true) {
    throw new ValidationError('Reset requires explicit { confirm: true }');
  }
  const topicId = body.topicId ? assertNonEmptyString(body.topicId, 'topicId', 64) : null;
  return { confirm: true, topicId };
}
