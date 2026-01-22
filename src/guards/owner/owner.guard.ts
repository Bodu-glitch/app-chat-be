import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { WsException } from '@nestjs/websockets';
import { Socket } from 'socket.io';
import Redis from 'ioredis';

@Injectable()
export class OwnerGuard implements CanActivate {
  private redis: Redis;

  constructor() {
    // Initialize Redis client (defaults to localhost:6379 if REDIS_URL not set)
    this.redis = process.env.REDIS_URL ? new Redis(process.env.REDIS_URL) : new Redis();
  }

  async canActivate(
    context: ExecutionContext,
  ): Promise<boolean> {
    const client = context.switchToWs().getClient<Socket>();
    const data: any = context.switchToWs().getData();

    const roomId = data?.roomId;
    if (!roomId) {
      throw new WsException('roomId is required');
    }

    try {
      const ownerSocketId = await this.redis.get(`roomOwners:${roomId}`);
      if (!ownerSocketId) {
        throw new WsException('Room not found or expired');
      }

      if (ownerSocketId !== client.id) {
        throw new WsException('Only room owner can perform this action');
      }

      return true;
    } catch (e: any) {
      if (e instanceof WsException) throw e;
      throw new WsException('Authorization check failed');
    }
  }
}
