import express from 'express';
import {randomUUID} from 'node:crypto';
import type {Listener, ListeningRoom} from '../../lib/audio/listenTogetherTypes.js';
import type {Track} from '../../types/index.js';

export const listenTogetherRouter = express.Router();
const presenceLease = 35_000;
const guestLease = 65_000;
const leaderLease = 150_000;
const people = new Map<string, Listener & {uid: string; token: string; seen: number}>();
const rooms = new Map<string, ListeningRoom>();
const invitations = new Map<string, {room: string; from: string; to: string; expires: number}>();

function roomOf(id: string) {
  return [...rooms.values()].find(room => room.members.some(member => member.id === id));
}

function close(room: ListeningRoom) {
  rooms.delete(room.id);
  for (const [id, invite] of invitations) if (invite.room === room.id) invitations.delete(id);
}

function startWhenReady(room: ListeningRoom, now: number) {
  if (room.phase !== 'buffering' || !room.members.every(member => room.ready.includes(member.id))) return;
  room.phase = 'playing';
  room.startsAt = now + 950;
}

function remove(room: ListeningRoom, id: string, now: number) {
  if (room.leader === id) { close(room); return; }
  room.members = room.members.filter(member => member.id !== id);
  room.ready = room.ready.filter(member => member !== id);
  startWhenReady(room, now);
}

function wait(room: ListeningRoom, position: number, key = randomUUID() as string) {
  room.key = key;
  room.phase = 'buffering';
  room.position = position;
  room.startsAt = 0;
  room.ready = [];
}

function trackFrom(value: Partial<Track> | null): Track | null {
  if (!value || value.source !== 'ytmusic' || typeof value.id !== 'string' ||
      !/^ytm:[\w-]{11}$/.test(value.id) || !Number.isFinite(value.duration) || value.duration! < 0) return null;
  const sourceId = value.id.slice(4);
  const string = (input: unknown) => typeof input === 'string' ? input.slice(0, 200) : '';
  return {id: value.id, sourceId, cloudKey: 'ytmusic://' + sourceId, source: 'ytmusic', duration: value.duration!,
    title: string(value.title), artist: string(value.artist), album: string(value.album),
    artworkUrl: typeof value.artworkUrl === 'string' && /^https:\/\//.test(value.artworkUrl)
      ? value.artworkUrl.slice(0, 512) : undefined};
}

listenTogetherRouter.use(express.json({limit: '48kb'}));
listenTogetherRouter.post('/', (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const account = res.locals.account;
  if (account?.access !== 'approved') return res.sendStatus(403);
  const allowed = [process.env.SONORA_PUBLIC_ORIGIN || 'https://enzo-pc.tail1214fa.ts.net:8443',
    'http://localhost:3000', 'http://localhost:4173', 'http://127.0.0.1:4173', 'http://127.0.0.1:4175'];
  if (!allowed.includes(req.get('Origin') || '')) return res.sendStatus(403);

  const body = req.body || {};
  if (typeof body.device !== 'string' || !/^[\da-f-]{36}$/i.test(body.device)) return res.sendStatus(400);
  const now = Date.now();
  const token = account.uid + ':' + body.device;
  for (const [personToken, person] of people) {
    if (personToken === token) continue;
    const room = roomOf(person.id);
    const lease = room ? (room.leader === person.id ? leaderLease : guestLease) : presenceLease;
    if (now - person.seen <= lease) continue;
    if (room) remove(room, person.id, now);
    people.delete(personToken);
  }
  for (const [id, invite] of invitations) if (invite.expires < now) invitations.delete(id);

  let person = people.get(token);
  if (!person) {
    if ([...people.values()].filter(other => other.uid === account.uid).length >= 12) return res.sendStatus(429);
    person = {id: randomUUID(), uid: account.uid, token, name: account.name, seen: now};
    people.set(token, person);
  }
  person.seen = now;
  person.name = account.name;
  const publicPerson = ({id, name}: Listener) => ({id, name});
  const self = person.id;
  let room = roomOf(self);
  const others = [...people.values()].filter(other => other.uid !== account.uid && (now - other.seen <= presenceLease || room?.members.some(member => member.id === other.id)));
  const fail = (error: string) => res.status(409).json({error});
  switch (body.action) {
    case 'poll': break;
    case 'invite': {
      const target = others.find(other => other.id === body.target);
      if (!target || roomOf(target.id)) return fail('That listener is unavailable.');
      if (room && room.leader !== self) return fail('Only the leader can invite listeners.');
      if (!room && [...people.values()].some(other => other.uid === account.uid && roomOf(other.id))) return fail('You already have a session on another device.');
      if (!room) {
        room = {id: randomUUID(), leader: self, members: [publicPerson(person)], ready: [], phase: 'paused',
          key: randomUUID(), track: null, position: 0, startsAt: 0};
        rooms.set(room.id, room);
      }
      if (![...invitations.values()].some(invite => invite.room === room!.id && invite.to === target.id)) {
        invitations.set(randomUUID(), {room: room.id, from: self, to: target.id, expires: now + 60_000});
      }
      break;
    }
    case 'accept':
    case 'decline': {
      const invite = invitations.get(body.invitation);
      if (!invite || invite.to !== self) return fail('This invitation has expired.');
      if (body.action === 'decline') { invitations.delete(body.invitation); break; }
      const invitedRoom = rooms.get(invite.room);
      if (!invitedRoom || invitedRoom.leader !== invite.from) return fail('This invitation has expired.');
      if (room || [...people.values()].some(other => other.uid === account.uid && roomOf(other.id))) return fail('Leave your current session before joining.');
      if (invitedRoom.members.length >= 8) return fail('This session is full.');
      invitations.delete(body.invitation);
      room = invitedRoom;
      room.members.push(publicPerson(person));
      if (room.phase === 'playing') wait(room, room.position + Math.max(0, now - room.startsAt) / 1000);
      break;
    }
    case 'leave':
      if (room) remove(room, self, now);
      break;
    case 'lead':
    case 'remove':
      if (room?.leader !== self || body.target === self || !room.members.some(member => member.id === body.target)) return fail('Only the leader can manage this session.');
      if (body.action === 'lead') {
        room.leader = body.target;
        room.handoff = Array.isArray(body.queue) ? body.queue.slice(0, 30).map(trackFrom).filter((track: Track | null): track is Track => !!track) : [];
        for (const [id, invite] of invitations) if (invite.room === room.id) invitations.delete(id);
      } else remove(room, body.target, now);
      break;
    case 'prepare':
    case 'pause': {
      if (room?.id !== body.room || room?.leader !== self || typeof body.key !== 'string' ||
          !/^[\da-f-]{36}$/i.test(body.key) || !Number.isFinite(body.position)) return fail('Only the leader can control playback.');
      // A transport request can be repeated when the client missed its response.
      if (room.key === body.key) break;
      const track = trackFrom(body.track);
      if (!track && body.action === 'prepare') return fail('Choose a Sonora music track to play together.');
      const position = Math.max(0, Math.min(body.position, track?.duration ? Math.max(0, track.duration - .2) : 86400));
      wait(room, position, body.key);
      room.track = track;
      delete room.handoff;
      if (body.action === 'pause') room.phase = 'paused';
      break;
    }
    case 'ready':
    case 'stall':
      if (!room || room.id !== body.room || room.key !== body.key) break;
      if (body.action === 'ready' && room.phase === 'buffering') {
        if (!room.ready.includes(self)) room.ready.push(self);
        startWhenReady(room, now);
      }
      if (body.action === 'stall' && room.phase === 'playing' && now > room.startsAt + 1200) {
        const expected = room.position + (now - room.startsAt) / 1000;
        if (room.track?.duration && expected >= room.track.duration - 1) break;
        wait(room, expected);
      }
      break;
    default: return res.sendStatus(400);
  }
  res.json({serverNow: now, self, online: [...new Map(others.sort((a,b) => Number(!!roomOf(b.id)) - Number(!!roomOf(a.id)) || a.seen - b.seen)
    .map(other => [other.uid, {...publicPerson(other), busy: !!roomOf(other.id)}])).values()],
    invited: [...invitations.values()].filter(invite => invite.room === room?.id).map(invite => invite.to),
    invitations: [...invitations].flatMap(([id, invite]) => {
      const sender = invite.to === self && rooms.has(invite.room) && others.find(other => other.id === invite.from);
      return sender ? [{id, from: publicPerson(sender)}] : [];
    }), room: room ? {...room, handoff: room.leader === self ? room.handoff : undefined} : null});
});
