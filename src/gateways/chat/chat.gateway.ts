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
import { UsePipes, ValidationPipe } from '@nestjs/common';
import { SendMessageDto, RoomActionDto } from './chat.dto';

@WebSocketGateway(80, {
  cors: { origin: '*' },
  namespace: '/chat',
})
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  // roomId -> ownerSocketId
  private roomOwners = new Map<string, string>();
  // socketId -> roomId (for quick lookup)
  private socketRooms = new Map<string, string>();
  // socketId -> sender name
  private socketNames = new Map<string, string>();

  handleConnection(@ConnectedSocket() client: Socket) {
    console.log('Client connected (gateway):', client.id);
  }

  handleDisconnect(@ConnectedSocket() client: Socket) {
    console.log('Client disconnected (gateway):', client.id);
    const roomId = this.socketRooms.get(client.id);
    const sender = this.socketNames.get(client.id) || client.id;
    if (roomId) {
      // notify leave to room
      this.server
        .to(roomId)
        .emit('room:member_left', { memberId: client.id, sender });
    }

    if (!roomId) return;

    // If disconnecting client is the owner, kick everyone
    const ownerId = this.roomOwners.get(roomId);
    if (ownerId && ownerId === client.id) {
      // notify and disconnect all members
      this.server
        .to(roomId)
        .emit('room:kick', { reason: 'owner_disconnected' });
      // Force all sockets in room to leave
      const room = this.server.sockets.adapter.rooms.get(roomId);
      if (room) {
        for (const socketId of room) {
          const s = this.server.sockets.sockets.get(socketId);

          if (s) {
            s.leave(roomId);
            this.socketRooms.delete(socketId);
            s.disconnect(true);
          }
        }
      }
      this.roomOwners.delete(roomId);
    } else {
      // Non-owner just leaves
      client.leave(roomId);
      this.socketRooms.delete(client.id);
    }

    this.socketNames.delete(client.id);
  }

  @SubscribeMessage('room:create')
  handleCreateRoom(@ConnectedSocket() client: Socket) {
    const roomId = uuidv4();
    this.roomOwners.set(roomId, client.id);
    client.join(roomId);
    this.socketRooms.set(client.id, roomId);
    // send room id back to creator
    client.emit('room:created', { roomId });
    console.log(`Room created ${roomId} by ${client.id}`);
  }

  @SubscribeMessage('room:join')
  @UsePipes(new ValidationPipe({ transform: true }))
  handleJoinRoom(
    @MessageBody() payload: RoomActionDto,
    @ConnectedSocket() client: Socket,
  ) {
    const { roomId, sender } = payload || ({} as RoomActionDto);
    if (!roomId || !this.roomOwners.has(roomId)) {
      client.emit('room:error', { message: 'Room not found' });
      return;
    }
    if (!sender) {
      client.emit('room:error', { message: 'Sender required' });
      return;
    }
    this.socketNames.set(client.id, sender);
    client.join(roomId);
    this.socketRooms.set(client.id, roomId);
    client.emit('room:joined', { roomId });
    // notify room
    this.server
      .to(roomId)
      .emit('room:member_joined', { memberId: client.id, sender });
    console.log(`Client ${client.id} (${sender}) joined room ${roomId}`);
  }

  @SubscribeMessage('room:leave')
  @UsePipes(new ValidationPipe({ transform: true }))
  handleLeaveRoom(
    @MessageBody() payload: RoomActionDto,
    @ConnectedSocket() client: Socket,
  ) {
    const { roomId, sender } = payload || ({} as RoomActionDto);
    if (!roomId) return;
    client.leave(roomId);
    this.socketRooms.delete(client.id);
    this.server
      .to(roomId)
      .emit('room:member_left', { memberId: client.id, sender });
  }

  @SubscribeMessage('message')
  @UsePipes(new ValidationPipe({ transform: true }))
  handleMessage(
    @MessageBody() payload: SendMessageDto,
    @ConnectedSocket() client: Socket,
  ) {
    // Only allow messages from clients actually in the room
    const currentRoom = this.socketRooms.get(client.id);
    if (!currentRoom || currentRoom !== payload.roomId) {
      client.emit('room:error', { message: 'Not in room' });
      return;
    }
    const senderName =
      this.socketNames.get(client.id) || payload.sender || client.id;
    // Broadcast within the room
    this.server.to(payload.roomId).emit('message', {
      id: uuidv4(),
      text: payload.text,
      sender: senderName,
      timestamp: Date.now(),
    });
    return { status: 'ok' };
  }
}
