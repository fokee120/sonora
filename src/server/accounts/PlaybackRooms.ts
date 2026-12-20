import { randomUUID } from 'node:crypto';
import type { DeliveredCommand, PlaybackCommand, SharedSnapshot } from '../../lib/audio/sharedPlaybackTypes.js';

type Device = { id: string; name: string; seen: number; commands: DeliveredCommand[]; receipts: Map<string, number> };
type Room = {
  devices: Map<string, Device>;
  owner: string | null;
  until: number;
  snapshot: SharedSnapshot | null;
  transfer: string | null;
  epoch: number;
  revision: number;
  queueRevision: number;
  sequence: number;
  stateSequence: number;
  applied: number;
  waiters: Set<() => void>;
};

const leaseDuration = 10_000;
const deviceLifetime = 30_000;

export class PlaybackRooms {
  readonly instance = randomUUID();
  private rooms = new Map<string, Room>();

  private changed(room: Room) {
    room.revision++;
    for (const wake of room.waiters) wake();
  }

  private setOwner(room: Room, owner: string | null) {
    if (room.owner) {
      const old = room.devices.get(room.owner);
      if (old) old.commands = [];
    }
    room.owner = owner;
    room.transfer = null;
    room.until = owner ? Date.now() + leaseDuration : 0;
    room.epoch++;
    room.stateSequence = 0;
    if (!owner && room.snapshot) room.snapshot = { ...room.snapshot, playing: false, loading: false };
    this.changed(room);
  }

  room(uid: string) {
    let room = this.rooms.get(uid);
    if (!room) {
      room = { devices: new Map(), owner: null, until: 0, snapshot: null, transfer: null,
        epoch: 0, revision: 0, queueRevision: 0, sequence: 0, stateSequence: 0, applied: 0, waiters: new Set() };
      this.rooms.set(uid, room);
    }
    const now = Date.now();
    if (room.owner && room.until <= now) {
      const target = room.transfer && room.devices.get(room.transfer);
      this.setOwner(room, target && now - target.seen < deviceLifetime ? target.id : null);
    }
    let expired = false;
    for (const [id, device] of room.devices) {
      if (id !== room.owner && now - device.seen >= deviceLifetime) {
        room.devices.delete(id);
        expired = true;
      }
    }
    if (expired) this.changed(room);
    return room;
  }

  heartbeat(uid: string, id: string, name: string, snapshot?: SharedSnapshot, ack = false, epoch?: number,
    update?: { applied?: number; keepQueue?: boolean; knownQueue?: number; stateSequence?: number }) {
    const room = this.room(uid);
    let device = room.devices.get(id);
    if (!device) {
      if (room.devices.size >= 16) throw Error('Too many devices');
      device = { id, name, seen: Date.now(), commands: [], receipts: new Map() };
      room.devices.set(id, device);
      this.changed(room);
    }
    if (name !== device.name) { device.name = name; this.changed(room); }
    device.seen = Date.now();
    if (room.owner === id && (epoch === room.epoch || !update)) {
      room.until = Date.now() + leaseDuration;
      const accepted = update?.stateSequence === undefined || update.stateSequence > room.stateSequence;
      if (snapshot && accepted && update?.stateSequence !== undefined) room.stateSequence = update.stateSequence;
      const last = device.commands.at(-1)?.sequence ?? room.applied;
      if (accepted && update?.applied !== undefined && update.applied >= room.applied && update.applied <= last) {
        room.applied = update.applied;
        device.commands = device.commands.filter(command => command.sequence > room.applied);
      }
      if (snapshot && accepted && epoch === room.epoch && (update || !device.commands.length)) {
        if (update?.keepQueue && room.snapshot) {
          snapshot = { ...snapshot, queue: room.snapshot.queue, items: room.snapshot.items, manualBase: room.snapshot.manualBase };
        } else {
          room.queueRevision++;
        }
        room.snapshot = { ...snapshot, sampledAt: Date.now() };
        this.changed(room);
      }
      if (room.transfer && ack && epoch === room.epoch) this.setOwner(room, room.transfer);
    }
    const commands = update ? device.commands : device.commands.splice(0);
    return this.view(uid, id, commands, update?.knownQueue);
  }

  view(uid: string, id: string, commands: DeliveredCommand[] = [], knownQueue?: number) {
    const room = this.room(uid);
    const receipts = room.devices.get(id)?.receipts;
    let latestReceipt: { requestId: string; sequence: number } | undefined;
    if (receipts) for (const [requestId, sequence] of receipts) latestReceipt = { requestId, sequence };
    const snapshot = room.snapshot && knownQueue === room.queueRevision
      ? { ...room.snapshot, queue: [], items: undefined, manualBase: undefined } : room.snapshot;
    return {
      instance: this.instance, owner: room.owner, leaseMs: room.owner === id ? Math.max(0, room.until - Date.now() - 750) : 0,
      epoch: room.epoch, revision: room.revision, queueRevision: room.queueRevision, serverNow: Date.now(),
      applied: room.applied, ownerStateSequence: room.owner === id ? room.stateSequence : undefined, receipt: latestReceipt, revoked: room.owner === id && !!room.transfer, snapshot, commands,
      devices: [...room.devices.values()].map(device => ({ id: device.id, name: device.name, active: device.id === room.owner })),
    };
  }

  watch(uid: string, id: string, revision: number, signal: AbortSignal) {
    const room = this.room(uid);
    if (!room.devices.has(id) || room.revision !== revision || signal.aborted) return Promise.resolve();
    return new Promise<void>(resolve => {
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cleanup);
        room.waiters.delete(cleanup);
        resolve();
      };
      const timer = setTimeout(cleanup, 7_000);
      room.waiters.add(cleanup);
      signal.addEventListener('abort', cleanup, { once: true });
    });
  }

  watchView(uid: string, id: string, knownQueue?: number) {
    const room = this.room(uid);
    return this.view(uid, id, room.owner === id ? room.devices.get(id)?.commands : [], knownQueue);
  }

  claim(uid: string, id: string) {
    const room = this.room(uid);
    if (!room.devices.has(id)) throw Error('Device is not online');
    if (!room.owner) this.setOwner(room, id);
    return room.owner === id && !room.transfer;
  }

  command(uid: string, id: string, command: PlaybackCommand, requestId?: string) {
    const room = this.room(uid);
    const sender = room.devices.get(id);
    if (!sender) throw Error('Device is not online');
    const receipt = requestId && sender.receipts.get(requestId);
    if (typeof receipt === 'number') return receipt;
    let sequence = 0;
    if (command.action === 'transfer') {
      if (!room.devices.has(command.target)) throw Error('Device is no longer online');
      if (room.owner !== command.target) {
        if (!room.owner) this.setOwner(room, command.target);
        else { room.transfer = command.target; this.changed(room); }
      }
    } else {
      const owner = room.owner && room.devices.get(room.owner);
      if (!owner || room.transfer) throw Error('Choose an online device first');
      if (owner.commands.length >= 32) throw Error('Playback controls are busy');
      sequence = ++room.sequence;
      owner.commands.push({ ...command, sequence });
      this.changed(room);
    }
    if (requestId) {
      sender.receipts.set(requestId, sequence);
      if (sender.receipts.size > 64) sender.receipts.delete(sender.receipts.keys().next().value!);
    }
    return sequence;
  }

  release(uid: string, id?: string) {
    const room = this.room(uid);
    if (room.owner && (!id || room.owner === id)) this.setOwner(room, null);
    else this.changed(room);
  }
}

export const playbackRooms = new PlaybackRooms();
