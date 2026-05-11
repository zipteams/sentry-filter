import { DynamicModule, Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { SmartSentryFilter, SmartSentryFilterOptions } from './smart-sentry.filter';

/**
 * NestJS module that registers {@link SmartSentryFilter} as a global exception
 * filter via `APP_FILTER`.
 *
 * @example
 * ```typescript
 * // app.module.ts
 * @Module({
 *   imports: [
 *     SmartSentryFilterModule.forRoot({
 *       internalErrorResponse: { code: 500, message: 'Something went wrong' },
 *     }),
 *   ],
 * })
 * export class AppModule {}
 * ```
 */
@Module({})
export class SmartSentryFilterModule {
  static forRoot(options: SmartSentryFilterOptions = {}): DynamicModule {
    return {
      module: SmartSentryFilterModule,
      global: true,
      providers: [
        {
          provide: APP_FILTER,
          useValue: new SmartSentryFilter(options),
        },
      ],
    };
  }
}
