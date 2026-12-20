import {
    DATABASE_ERROR_DEFAULT,
    INTERNAL_SERVER_ERROR_DEFAULT,
    SERVICE_UNAVAILABLE_DEFAULT,
} from "./generic-messages";

export class AppError extends Error {
public readonly statusCode: number;
public readonly isOperational: boolean; 
public readonly details?: any;
// Machine-readable reason, emitted next to the message so a client can act on
// the specific case instead of matching message text. Optional: only errors that
// need it set one.
public readonly code?: string;
constructor(
    message: string,
    statusCode: number,
    isOperational = true,
    details?: any,
    code?: string
) {
    super(message);
    this.statusCode = statusCode;
    this.isOperational = isOperational;
    this.details = details;
    this.code = code;
    Error.captureStackTrace(this, this.constructor);

}}

export class NotFoundError extends AppError {
    constructor(
        message= 'Resource not found'
    ) {
        super(message, 404);
    }
}

export class ValidationError extends AppError {
    constructor(
        message = 'Validation error',
        details?: any
    ) {
        super(message, 400, true, details);
    }
}

export class AuthError extends AppError {
    constructor(
        message = 'Authentication failed',
        code?: string
    ) {
        super(message, 401, true, undefined, code);
    }
}

export class ForbiddenError extends AppError {  
    // `code` is the refusal a client can act on. Without one a 403 is only a sentence:
    // the admin guard's MFA_REQUIRED is what tells the admin app to ask for a code.
    constructor(
        message = 'Access forbidden',
        code?: string
    ) {
        super(message, 403, undefined, undefined, code);
    }
}

export class DatabaseError extends AppError {   
    constructor(
        message = DATABASE_ERROR_DEFAULT,
        details?: any
    ) {
        super(message, 500, false, details);
    }
}

export class InternalServerError extends AppError {         
    constructor(
        message = INTERNAL_SERVER_ERROR_DEFAULT,
        details?: any
    ) {
        super(message, 500, false, details);
    }
}   

export class RateLimitError extends AppError {           
    constructor(
        message = 'Too many requests, please try again later.'
    ) {
        super(message, 429);
    }
}

export class ConflictError extends AppError {               
    constructor(
        message = 'Conflict error',
        details?: any
    ) {
        super(message, 409, true, details);
    }
}

export class ServiceUnavailableError extends AppError {       
    constructor(
        message = SERVICE_UNAVAILABLE_DEFAULT,
        details?: any
    ) {
        super(message, 503, false, details);
    }
}

export class UnauthorizedError extends AppError {   
    constructor(
        message = 'Unauthorized access',
        details?: any
    ) {
        super(message, 401, true, details);
    }
}

export class BadRequestError extends AppError {
    constructor(
        message = 'Bad request',
        details?: any
    ) {
        super(message, 400, true, details);
    }
}
export class MethodNotAllowedError extends AppError {
    constructor(
        message = 'Method not allowed',
        details?: any
    ) {
        super(message, 405, true, details);
    }
}
export class NotAcceptableError extends AppError {
    constructor(
        message = 'Not acceptable',
        details?: any
    ) {
        super(message, 406, true, details);
    }
}
