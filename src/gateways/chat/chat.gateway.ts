import {
  ConnectedSocket,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  MessageBody,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { v4 as uuidv4 } from 'uuid';
import { UseGuards, UseInterceptors, UsePipes, ValidationPipe } from '@nestjs/common';
import { SendMessageDto, RoomActionDto, KickMemberDto } from './chat.dto';
// import dotenv to load env variables from .env file
import * as dotenv from 'dotenv';
dotenv.config();

// Use ioredis to persist gateway maps
import Redis from 'ioredis';
import { LoggingInterceptor } from '../../interceptors/logging/logging.interceptor';
import { OwnerGuard } from '../../guards/owner/owner.guard';

// Initialize Redis client (defaults to localhost:6379 if REDIS_URL not set)
const redis = process.env.REDIS_URL ? new Redis(process.env.REDIS_URL) : new Redis();

@WebSocketGateway(Number.parseInt(process.env.GATWAY_PORT ?? '80', 10), {
  cors: { origin: '*' },
  namespace: '/chat',
})
@UseInterceptors(LoggingInterceptor)
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  // Redis-backed helpers: roomOwners //roomId -> ownerSocketId
  private async setRoomOwner(roomId: string, ownerSocketId: string) {
    await redis.set(`roomOwners:${roomId}`, ownerSocketId);
  }

  private async getRoomOwner(roomId: string): Promise<string | null> {
    return await redis.get(`roomOwners:${roomId}`);
  }

  private async deleteRoomOwner(roomId: string) {
    await redis.del(`roomOwners:${roomId}`);
  }

  // socketRooms //// socketId -> roomId
  private async setSocketRoom(socketId: string, roomId: string) {
    await redis.set(`socketRooms:${socketId}`, roomId);
  }

  private async getSocketRoom(socketId: string): Promise<string | null> {
    return await redis.get(`socketRooms:${socketId}`);
  }

  private async deleteSocketRoom(socketId: string) {
    await redis.del(`socketRooms:${socketId}`);
  }

  // socketNames // socketId -> sender name
  private async setSocketName(socketId: string, sender: string) {
    await redis.set(`socketNames:${socketId}`, sender);
  }

  private async getSocketName(socketId: string): Promise<string | null> {
    return await redis.get(`socketNames:${socketId}`);
  }

  private async deleteSocketName(socketId: string) {
    await redis.del(`socketNames:${socketId}`);
  }

  // Centralized room-expired handling. Returns false if room doesn't exist/expired and performs cleanup.
  private async ensureRoomValid(
    roomId: string,
    client?: Socket,
  ): Promise<boolean> {
    const ownerId = await this.getRoomOwner(roomId);
    if (ownerId) return true;
    console.log('[Gateway] Room expired:', roomId);

    // Emit error to requester
    if (client) {
      client.emit('room:error', { message: 'phòng này đã hết hạn' });
    }

    // Notify and disconnect all members
    try {
      this.server.to(roomId).emit('room:kick', { reason: 'room_expired' });
      const sockets = await this.server.in(roomId).fetchSockets();
      if (sockets && sockets.length) {
        for (const s of sockets) {
          try {
            s.leave(roomId);
          } catch {}
          await this.deleteSocketRoom(s.id);
        }
      }
    } catch (e) {
      // swallow to avoid cascading errors
    }

    await this.deleteRoomOwner(roomId);
    return false;
  }

  handleConnection(@ConnectedSocket() client: Socket) {
    console.log('Client connected (gateway):', client.id);
  }

  async handleDisconnect(@ConnectedSocket() client: Socket) {
    console.log('Client disconnected (gateway):', client.id);
    const roomId = await this.getSocketRoom(client.id);
    const sender = (await this.getSocketName(client.id)) || client.id;
    if (roomId) {
      // notify leave to room
      this.server
        .to(roomId)
        .emit('room:member_left', { memberId: client.id, sender });
    }

    if (!roomId) {
      return;
    }

    // If disconnecting client is the owner, kick everyone
    const ownerId = await this.getRoomOwner(roomId);
    if (ownerId && ownerId === client.id) {
      // notify and disconnect all members
      this.server
        .to(roomId)
        .emit('room:kick', { reason: 'owner_disconnected' });
      // Force all sockets in room to leave
      const room = await this.server.in(roomId).fetchSockets();

      console.log('Owner disconnected, closing room:', room);
      if (room) {
        for (const socket of room) {
          try {
            socket.leave(roomId);
          } catch {}
          await this.deleteSocketRoom(socket.id);
        }
      }
      await this.deleteRoomOwner(roomId);
    } else {
      // Non-owner just leaves
      client.leave(roomId);
    }
    await this.deleteSocketRoom(client.id);
    await this.deleteSocketName(client.id);
  }

  @SubscribeMessage('room:create')
  async handleCreateRoom(@ConnectedSocket() client: Socket) {
    const roomId = uuidv4();
    await this.setRoomOwner(roomId, client.id);
    client.join(roomId);
    await this.setSocketRoom(client.id, roomId);
    // send room id back to creator
    client.emit('room:created', { roomId });
    console.log(`Room created ${roomId} by ${client.id}`);
  }

  @SubscribeMessage('room:join')
  async handleJoinRoom(
    @MessageBody() payload: RoomActionDto,
    @ConnectedSocket() client: Socket,
  ) {
    const { roomId, sender } = payload || ({} as RoomActionDto);
    if (!roomId) {
      client.emit('room:error', { message: 'Room not found' });
      return;
    }

    // Ensure room exists in redis; if expired, this returns false and performs cleanup
    const valid = await this.ensureRoomValid(roomId, client);
    if (!valid) return;

    if (!sender) {
      client.emit('room:error', { message: 'Sender required' });
      return;
    }
    await this.setSocketName(client.id, sender);
    client.join(roomId);
    await this.setSocketRoom(client.id, roomId);
    // include ownerId for clients to know who owns the room
    const ownerId = await this.getRoomOwner(roomId);
    client.emit('room:joined', { roomId, ownerId });
    // notify room
    this.server
      .to(roomId)
      .emit('room:member_joined', { memberId: client.id, sender });
    console.log(`Client ${client.id} (${sender}) joined room ${roomId}`);
  }

  @SubscribeMessage('room:leave')
  async handleLeaveRoom(
    @MessageBody() payload: RoomActionDto,
    @ConnectedSocket() client: Socket,
  ) {
    const { roomId, sender } = payload || ({} as RoomActionDto);
    if (!roomId) return;

    const valid = await this.ensureRoomValid(roomId, client);
    if (!valid) return;

    client.leave(roomId);
    await this.deleteSocketRoom(client.id);
    this.server
      .to(roomId)
      .emit('room:member_left', { memberId: client.id, sender });
  }

  @SubscribeMessage('message')
  async handleMessage(
    @MessageBody() payload: SendMessageDto,
    @ConnectedSocket() client: Socket,
  ) {
    // Only allow messages from clients actually in the room
    const currentRoom = await this.getSocketRoom(client.id);
    if (!currentRoom || currentRoom !== payload.roomId) {
      client.emit('room:error', { message: 'Not in room' });
      return;
    }

    const valid = await this.ensureRoomValid(payload.roomId, client);
    if (!valid) return;

    const senderName =
      (await this.getSocketName(client.id)) || payload.sender || client.id;
    // Broadcast within the room
    this.server.to(payload.roomId).emit('message', {
      id: uuidv4(),
      text: payload.text,
      sender: senderName,
      timestamp: Date.now(),
    });
    return { status: 'ok' };
  }

  @SubscribeMessage('room:kick_member')
  @UseGuards(OwnerGuard)
  async handleKickMember(
    @MessageBody() payload: KickMemberDto,
    @ConnectedSocket() client: Socket,
  ) {
    const { roomId, targetSocketId } = payload;

    const valid = await this.ensureRoomValid(roomId, client);
    if (!valid) return;

    if (targetSocketId === client.id) {
      client.emit('room:error', { message: 'Owner cannot kick themselves' });
      return;
    }

    // ensure target is in the room
    const currentRoomOfTarget = await this.getSocketRoom(targetSocketId);
    if (!currentRoomOfTarget || currentRoomOfTarget !== roomId) {
      client.emit('room:error', { message: 'Target is not in this room' });
      return;
    }

    // find target socket in the room and kick
    const sockets = await this.server.in(roomId).fetchSockets();
    const target = sockets.find((s) => s.id === targetSocketId);
    if (!target) {
      client.emit('room:error', { message: 'Target not found in room' });
      return;
    }

    try {
      target.emit('room:kick', { reason: 'owner_kicked' });
      try {
        target.leave(roomId);
      } catch {}
      await this.deleteSocketRoom(targetSocketId);
      const sender = (await this.getSocketName(targetSocketId)) || targetSocketId;
      this.server
        .to(roomId)
        .emit('room:member_left', { memberId: targetSocketId, sender });
    } catch (e) {
      client.emit('room:error', { message: 'Failed to kick member' });
    }
  }
}
