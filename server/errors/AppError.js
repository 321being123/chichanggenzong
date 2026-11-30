'use strict';

class AppError extends Error {
  constructor(message, code, status, options = {}) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
    this.status = status;
  }
}

class ValidationError extends AppError {
  constructor(message, code = 'VALIDATION_ERROR') { super(message, code, 400); }
}

class ConflictError extends AppError {
  constructor(message, code = 'CONFLICT') { super(message, code, 409); }
}

class NotFoundError extends AppError {
  constructor(message, code = 'NOT_FOUND') { super(message, code, 404); }
}

class ForbiddenError extends AppError {
  constructor(message, code = 'FORBIDDEN') { super(message, code, 403); }
}

module.exports = { AppError, ValidationError, ConflictError, NotFoundError, ForbiddenError };
