import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { Socket } from 'socket.io';

@Injectable()
export class LoggingInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const messageName = context.switchToWs().getPattern()
    const data = context.switchToWs().getData<{}>()

    const now = Date.now();
    return next.handle().pipe(
      tap(() => {
        console.log(`Received message: ${messageName} with data:`, data);
        console.log(`Execution time... ${Date.now() - now}ms`);
      }),
    );
  }
}
