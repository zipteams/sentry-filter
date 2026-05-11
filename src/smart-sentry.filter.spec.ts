import 'reflect-metadata';
import { ArgumentsHost, HttpException } from '@nestjs/common';
import { SmartSentryFilter, DEFAULT_IGNORED_STATUSES } from './smart-sentry.filter';

// ─── Mock @sentry/nestjs ──────────────────────────────────────────────────────
// `jest.mock` is hoisted before variable declarations, so we cannot reference
// module-level `const` mock functions inside the factory. Use jest.fn() inline
// and expose them via a `__mocks` property to retrieve after hoisting.

jest.mock('@sentry/nestjs', () => {
  const captureException = jest.fn();
  const setTag = jest.fn();
  const setContext = jest.fn();

  return {
    __mocks: { captureException, setTag, setContext },
    withScope: jest.fn((cb: (scope: any) => void) => {
      cb({ setTag, setContext });
    }),
    captureException,
  };
});

// Helper to get the stable mock function references after module initialisation.
function mocks() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const sentry = require('@sentry/nestjs') as {
    __mocks: { captureException: jest.Mock; setTag: jest.Mock; setContext: jest.Mock };
  };
  return sentry.__mocks;
}

// ─── Host builders ────────────────────────────────────────────────────────────

function buildHttpHost(
  _exception: Error,
  _status: number,
  request: object = {},
): { host: ArgumentsHost; send: jest.Mock; statusFn: jest.Mock } {
  const send = jest.fn();
  const statusFn = jest.fn().mockReturnValue({ send });

  const host = {
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => ({
        method: 'GET',
        url: '/test',
        headers: {},
        body: { foo: 'bar' },
        ...request,
      }),
      getResponse: () => ({ status: statusFn }),
    }),
  } as unknown as ArgumentsHost;

  return { host, send, statusFn };
}

function buildGqlHost(): ArgumentsHost {
  return {
    getType: () => 'graphql',
    getArgs: () => [],
    getArgByIndex: () => undefined,
    switchToHttp: () => ({}),
    switchToRpc: () => ({}),
    switchToWs: () => ({}),
  } as unknown as ArgumentsHost;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('SmartSentryFilter', () => {
  let filter: SmartSentryFilter;

  beforeEach(() => {
    jest.clearAllMocks();
    filter = new SmartSentryFilter();
  });

  // ── DEFAULT_IGNORED_STATUSES ──────────────────────────────────────────────

  describe('DEFAULT_IGNORED_STATUSES', () => {
    it('contains all expected 4xx codes', () => {
      expect(DEFAULT_IGNORED_STATUSES).toEqual(
        expect.arrayContaining([400, 401, 403, 404, 405, 409, 422, 429]),
      );
    });
  });

  // ── 4xx: no Sentry capture ────────────────────────────────────────────────

  describe('4xx HttpExceptions', () => {
    it.each([400, 401, 403, 404, 405, 409, 422, 429])(
      'does NOT call captureException for status %i',
      (statusCode) => {
        const exception = new HttpException('bad', statusCode);
        const { host, statusFn, send } = buildHttpHost(exception, statusCode);

        filter.catch(exception, host);

        expect(mocks().captureException).not.toHaveBeenCalled();
        expect(statusFn).toHaveBeenCalledWith(statusCode);
        expect(send).toHaveBeenCalled();
      },
    );

    it('sends the HttpException getResponse() body for 4xx', () => {
      const body = { statusCode: 404, message: 'Not Found' };
      const exception = new HttpException(body, 404);
      const { host, send } = buildHttpHost(exception, 404);

      filter.catch(exception, host);

      expect(send).toHaveBeenCalledWith(body);
    });
  });

  // ── 5xx: Sentry capture ───────────────────────────────────────────────────

  describe('5xx errors', () => {
    it('DOES call captureException for a generic (non-HttpException) error', () => {
      const exception = new Error('Something exploded');
      const { host } = buildHttpHost(exception, 500);

      filter.catch(exception, host);

      expect(mocks().captureException).toHaveBeenCalledWith(exception);
    });

    it('sends internalErrorResponse for non-HttpException 500', () => {
      const exception = new Error('boom');
      const { host, send } = buildHttpHost(exception, 500);

      filter.catch(exception, host);

      expect(send).toHaveBeenCalledWith({ code: 500, message: 'Internal server error' });
    });

    it('DOES call captureException for 5xx HttpException', () => {
      const exception = new HttpException('Service error', 503);
      const { host } = buildHttpHost(exception, 503);

      filter.catch(exception, host);

      expect(mocks().captureException).toHaveBeenCalledWith(exception);
    });

    it('sets http.status_code tag in Sentry scope', () => {
      const exception = new Error('boom');
      const { host } = buildHttpHost(exception, 500);

      filter.catch(exception, host);

      expect(mocks().setTag).toHaveBeenCalledWith('http.status_code', '500');
    });

    it('sets request context in Sentry scope', () => {
      const exception = new Error('boom');
      const request = {
        method: 'POST',
        url: '/api/v1/test',
        headers: { 'x-custom': '1' },
        body: { data: 'x' },
      };
      const { host } = buildHttpHost(exception, 500, request);

      filter.catch(exception, host);

      expect(mocks().setContext).toHaveBeenCalledWith(
        'request',
        expect.objectContaining({ method: 'POST', url: '/api/v1/test' }),
      );
    });
  });

  // ── Default 500 response shape ────────────────────────────────────────────

  describe('default internalErrorResponse', () => {
    it('is { code: 500, message: "Internal server error" }', () => {
      const exception = new Error('unexpected');
      const { host, send } = buildHttpHost(exception, 500);

      filter.catch(exception, host);

      expect(send).toHaveBeenCalledWith({ code: 500, message: 'Internal server error' });
    });
  });

  // ── Custom internalErrorResponse ──────────────────────────────────────────

  describe('custom internalErrorResponse', () => {
    it('uses the custom response body for 500 errors', () => {
      const customResponse = {
        code: 500,
        message: 'Something went wrong',
        support: 'help@example.com',
      };
      filter = new SmartSentryFilter({ internalErrorResponse: customResponse });

      const exception = new Error('boom');
      const { host, send } = buildHttpHost(exception, 500);

      filter.catch(exception, host);

      expect(send).toHaveBeenCalledWith(customResponse);
    });
  });

  // ── Custom ignoredStatuses ────────────────────────────────────────────────

  describe('custom ignoredStatuses', () => {
    it('does NOT capture a status that is in the custom ignored list', () => {
      filter = new SmartSentryFilter({ ignoredStatuses: [503] });

      const exception = new HttpException('Maintenance', 503);
      const { host } = buildHttpHost(exception, 503);

      filter.catch(exception, host);

      expect(mocks().captureException).not.toHaveBeenCalled();
    });

    it('DOES capture 404 when it is NOT in a custom ignored list', () => {
      // Only ignore 503; 404 is now capturable.
      filter = new SmartSentryFilter({ ignoredStatuses: [503] });

      const exception = new HttpException('Not found', 404);
      const { host } = buildHttpHost(exception, 404);

      filter.catch(exception, host);

      expect(mocks().captureException).toHaveBeenCalledWith(exception);
    });
  });

  // ── captureBody option ────────────────────────────────────────────────────

  describe('captureBody option', () => {
    it('includes body in Sentry context by default', () => {
      filter = new SmartSentryFilter();
      const exception = new Error('boom');
      const request = {
        method: 'POST',
        url: '/test',
        headers: {},
        body: { secret: 'password' },
      };
      const { host } = buildHttpHost(exception, 500, request);

      filter.catch(exception, host);

      expect(mocks().setContext).toHaveBeenCalledWith(
        'request',
        expect.objectContaining({ body: { secret: 'password' } }),
      );
    });

    it('omits body from Sentry context when captureBody is false', () => {
      filter = new SmartSentryFilter({ captureBody: false });
      const exception = new Error('boom');
      const request = {
        method: 'POST',
        url: '/test',
        headers: {},
        body: { secret: 'password' },
      };
      const { host } = buildHttpHost(exception, 500, request);

      filter.catch(exception, host);

      expect(mocks().setContext).toHaveBeenCalledWith(
        'request',
        expect.objectContaining({ body: '[redacted]' }),
      );
    });
  });

  // ── GraphQL context ───────────────────────────────────────────────────────

  describe('GraphQL context', () => {
    let GraphQLError: any;

    beforeAll(() => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        GraphQLError = require('graphql').GraphQLError;
      } catch (_e) {
        GraphQLError = null;
      }
    });

    it('re-throws the original GraphQLError (required for GQL propagation)', () => {
      if (!GraphQLError) return;

      const originalError = new Error('DB failure');
      const gqlError = new GraphQLError('Wrapped', { originalError });
      const host = buildGqlHost();

      expect(() => filter.catch(gqlError, host)).toThrow(gqlError);
    });

    it('unwraps GraphQLError.originalError and captures 5xx originalError in Sentry', () => {
      if (!GraphQLError) return;

      const originalError = new Error('Internal DB error');
      const gqlError = new GraphQLError('Wrapped', { originalError });
      const host = buildGqlHost();

      expect(() => filter.catch(gqlError, host)).toThrow();
      expect(mocks().captureException).toHaveBeenCalledWith(originalError);
    });

    it('does NOT capture a 4xx originalError wrapped in GraphQLError', () => {
      if (!GraphQLError) return;

      const originalError = new HttpException('Not found', 404);
      const gqlError = new GraphQLError('Wrapped', { originalError });
      const host = buildGqlHost();

      expect(() => filter.catch(gqlError, host)).toThrow(gqlError);
      expect(mocks().captureException).not.toHaveBeenCalled();
    });

    it('captures a bare GraphQLError (no originalError) as 500', () => {
      if (!GraphQLError) return;

      const gqlError = new GraphQLError('Query failed');
      const host = buildGqlHost();

      expect(() => filter.catch(gqlError, host)).toThrow(gqlError);
      expect(mocks().captureException).toHaveBeenCalledWith(gqlError);
    });

    it('captures a non-GraphQL Error thrown in GQL context as 500', () => {
      const exception = new Error('raw error in resolver');
      const host = buildGqlHost();

      expect(() => filter.catch(exception, host)).toThrow(exception);
      expect(mocks().captureException).toHaveBeenCalledWith(exception);
    });
  });
});
