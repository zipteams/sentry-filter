import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';

// GraphQL types are optional peer dependencies — import dynamically to avoid hard
// runtime failures when graphql / @nestjs/graphql are not installed.
let GqlArgumentsHost: any;
let GraphQLError: any;
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  GqlArgumentsHost = require('@nestjs/graphql').GqlArgumentsHost;
} catch (_e) {
  /* graphql not installed — HTTP-only mode */
}
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  GraphQLError = require('graphql').GraphQLError;
} catch (_e) {
  /* graphql not installed — HTTP-only mode */
}

/** HTTP status codes that are NOT forwarded to Sentry by default (all 4xx noise). */
export const DEFAULT_IGNORED_STATUSES: number[] = [
  HttpStatus.BAD_REQUEST,       // 400
  HttpStatus.UNAUTHORIZED,      // 401
  HttpStatus.FORBIDDEN,         // 403
  HttpStatus.NOT_FOUND,         // 404
  HttpStatus.METHOD_NOT_ALLOWED, // 405
  HttpStatus.CONFLICT,          // 409
  HttpStatus.UNPROCESSABLE_ENTITY, // 422
  HttpStatus.TOO_MANY_REQUESTS, // 429
];

/** Default response body sent to clients for unhandled 500 errors. */
const DEFAULT_INTERNAL_ERROR_RESPONSE: Record<string, unknown> = {
  code: 500,
  message: 'Internal server error',
};

export interface SmartSentryFilterOptions {
  /**
   * HTTP status codes that will NOT be sent to Sentry.
   * Defaults to {@link DEFAULT_IGNORED_STATUSES} (all common 4xx codes).
   */
  ignoredStatuses?: number[];

  /**
   * Custom response body returned to clients when a 500 error occurs.
   * Defaults to `{ code: 500, message: 'Internal server error' }`.
   */
  internalErrorResponse?: Record<string, unknown>;

  /**
   * Whether to include the request body in the Sentry scope context.
   * Defaults to `true`. Set to `false` to avoid logging sensitive payloads.
   */
  captureBody?: boolean;
}

/**
 * NestJS global exception filter that routes only 5xx errors to Sentry.
 *
 * - 4xx errors (or any status in `ignoredStatuses`) are forwarded to the client
 *   as-is without touching Sentry.
 * - 5xx / unexpected errors are captured in Sentry with rich request context.
 * - GraphQL context: unwraps `GraphQLError.originalError`, applies same logic,
 *   then re-throws the original `GraphQLError` for proper GQL error propagation.
 */
@Catch()
export class SmartSentryFilter implements ExceptionFilter {
  private readonly ignoredSet: Set<number>;
  private readonly internalErrorResponse: Record<string, unknown>;
  private readonly captureBody: boolean;

  constructor(private readonly options: SmartSentryFilterOptions = {}) {
    this.ignoredSet = new Set(
      options.ignoredStatuses ?? DEFAULT_IGNORED_STATUSES,
    );
    this.internalErrorResponse =
      options.internalErrorResponse ?? DEFAULT_INTERNAL_ERROR_RESPONSE;
    this.captureBody = options.captureBody !== false; // default true
  }

  // ─── Sentry capture ────────────────────────────────────────────────────────

  private captureToSentry(
    exception: Error,
    status: number,
    request: any | undefined,
  ): void {
    if (this.ignoredSet.has(status)) return;

    Sentry.withScope((scope) => {
      try {
        const headers: Record<string, unknown> = request?.headers ?? {};

        // Support both Express (`req.method`) and Fastify (HTTP/2 pseudo-headers).
        const method: string =
          request?.method ??
          (headers[':method'] as string) ??
          'UNKNOWN';

        const url: string =
          request?.url ??
          (headers[':path'] as string) ??
          request?.originalUrl ??
          'UNKNOWN';

        const userAgent: string =
          (headers['user-agent'] as string) ||
          (headers['User-Agent'] as string) ||
          '';

        const ip: string =
          request?.ip ??
          request?.socket?.remoteAddress ??
          request?.connection?.remoteAddress ??
          '';

        scope.setTag('http.status_code', String(status));
        scope.setContext('request', {
          method,
          url,
          headers,
          query: request?.query ?? {},
          params: request?.params ?? {},
          body: this.captureBody ? (request?.body ?? {}) : '[redacted]',
          ip,
          userAgent,
        } as Record<string, unknown>);
      } catch (_e) {
        // Best-effort context building — never let scope errors suppress the capture.
        console.error('[SmartSentryFilter] Failed to build Sentry scope context', _e);
      }

      console.error(exception);
      Sentry.captureException(exception);
    });
  }

  // ─── ExceptionFilter implementation ────────────────────────────────────────

  catch(exception: Error, host: ArgumentsHost): void {
    // ── GraphQL path ──────────────────────────────────────────────────────────
    if (host.getType<string>() === 'graphql') {
      this.handleGraphql(exception, host);
      return;
    }

    // ── HTTP path ─────────────────────────────────────────────────────────────
    this.handleHttp(exception, host);
  }

  // ─── GraphQL handler ───────────────────────────────────────────────────────

  private handleGraphql(exception: Error, host: ArgumentsHost): void {
    let request: any | undefined;

    if (GqlArgumentsHost) {
      try {
        const gqlCtx: { req?: any } = GqlArgumentsHost.create(host).getContext();
        request = gqlCtx?.req;
      } catch (_e) {
        /* Could not extract request from GQL context — continue without it. */
      }
    }

    // Unwrap GraphQLError to inspect the real underlying exception.
    // Cast to `any` to access `.originalError` which is defined on GraphQLError
    // but not on the base `Error` type (GraphQL is an optional peer dep, loaded
    // dynamically, so the static type for `exception` is just `Error`).
    const maybeGqlError = exception as any;
    const sentryException: Error =
      GraphQLError &&
      exception instanceof GraphQLError &&
      maybeGqlError.originalError instanceof Error
        ? (maybeGqlError.originalError as Error)
        : exception;

    const status: number =
      sentryException instanceof HttpException
        ? sentryException.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    this.captureToSentry(sentryException, status, request);

    // Re-throw the original GraphQLError — GQL runtimes require it.
    throw exception;
  }

  // ─── HTTP handler ──────────────────────────────────────────────────────────

  private handleHttp(exception: Error, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<any>();
    const response = ctx.getResponse<any>();

    const status: number =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    this.captureToSentry(exception, status, request);

    let jsonResponse: unknown;

    if (status !== HttpStatus.INTERNAL_SERVER_ERROR) {
      // For known HttpExceptions (4xx, 503, etc.) use NestJS's formatted response.
      jsonResponse = (exception as HttpException).getResponse();
    } else {
      jsonResponse = this.internalErrorResponse;
    }

    // Fastify uses `.status().send()`, Express uses `.status().json()`.
    // We call both patterns; whichever is defined on the response will be used.
    if (typeof response.status === 'function') {
      const res = response.status(status);
      if (typeof res.send === 'function') {
        res.send(jsonResponse);
      } else if (typeof res.json === 'function') {
        res.json(jsonResponse);
      }
    } else if (typeof response.statusCode !== 'undefined') {
      // Fallback: set statusCode directly (raw Node.js ServerResponse).
      response.statusCode = status;
      if (typeof response.end === 'function') {
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify(jsonResponse));
      }
    }
  }
}
