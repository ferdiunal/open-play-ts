// The examples of the README's section about real-time matches, checked by the compiler. Nothing here runs.
import { createPlayerClient } from "@ferdiunal/open-play-ts/player";
import {
  createMatchClient, createNetClock, createRelayRoom, createRoomClient, createSimulatedLink,
  type MatchResult, type PlayerMatchState, type RoomPhase, type UnknownValue,
} from "@ferdiunal/open-play-ts/multiplayer";
import { createMatchServer, matchServerConfigFromEnvironment } from "@ferdiunal/open-play-ts/server";

declare const baseUrl: string;
declare const environmentId: string;
declare const result: MatchResult;
declare const ticket: string;
declare function draw(states: readonly unknown[], atMs: number): void;
declare function applyInput(playerId: string, body: string): void;
declare function openTicket(sessionId: string): void;
declare function loadMap(map: string): Promise<void>;

export async function rooms(): Promise<void> {
  const player = createPlayerClient({ baseUrl, environmentId });
  await player.session.signInGuest();
  await player.session.rename({ displayName: "Ayşe" });

  const rooms = createRoomClient({ player });
  const relay = createRelayRoom({ player });
  const { rooms: open } = await rooms.list({ mode: "five_v_five", build: "1.4.0", freeSeats: 2, withoutPassword: true });

  const first = open[0];
  if (first !== undefined) {
    const joined = await rooms.join(first.roomId, { build: "1.4.0" });
    rooms.startSeatWatch(joined.roomId);
    const clock = createNetClock({ intervalMs: 50 });
    const states: unknown[] = [];
    relay.subscribe((event) => {
      if (event.type === "host_state") {
        const state = JSON.parse(event.body) as { at: number };
        if (clock.observe(state.at, performance.now())) states.push(state);
      }
      if (event.type === "room_lost") rooms.stopSeatWatch();
    });
    await relay.join(joined);
    relay.publishInput(JSON.stringify({ move: 1 }));
    draw(states, clock.advance(16));
  }

  const room = await rooms.quickJoinOrCreate({ name: "Friday night", map: "harbour", mode: "five_v_five", build: "1.4.0" });
  const session = player.session.state;
  if (room.created && session.status === "authenticated") {
    await relay.join({ ...room, hostPlayerId: session.playerId });
    rooms.startHeartbeat(room.roomId, { phase: () => "live", relay });
    relay.subscribe((event) => {
      if (event.type === "guest_input") applyInput(event.playerId, event.body);
      if (event.type === "unseated_input") void rooms.heartbeatNow().catch(() => undefined);
    });
    relay.publishState(JSON.stringify({ at: performance.now() }));
    const sessionId: string = await rooms.finish(room.roomId, result);
    void sessionId;
  }
}

export async function ranked(): Promise<void> {
  const player = createPlayerClient({ baseUrl, environmentId });
  const match = createMatchClient({ player });
  match.subscribe((event) => {
    if (event.type === "match_found" && event.current.session) void match.accept(event.current.session.sessionId);
    if (event.type === "match_ready" && event.current.session) openTicket(event.current.session.sessionId);
  });
  await match.queueJoin("ranked_5v5", ["eu"]);
  const state: PlayerMatchState | UnknownValue | undefined = match.snapshot?.state;
  const exact: bigint | undefined = match.snapshot?.banUntilMs;
  void state; void exact;
}

export function badLine(): void {
  const webSocket = createSimulatedLink({ allowSimulatedLink: true, link: { latencyMs: 60, jitterMs: 20, lossPercent: 1 } });
  const player = createPlayerClient({ baseUrl, environmentId, realtime: { webSocket }, profile: "second", diagnostics: (event) => { if (event.kind === "request") void event.durationMs; } });
  void player.realtime.link.quality;
  // @ts-expect-error the line is only made worse where the game allows it
  createSimulatedLink({ link: { latencyMs: 60 } });
}

export async function matchServer(): Promise<void> {
  const server = createMatchServer({ config: matchServerConfigFromEnvironment() });
  server.subscribe((event) => {
    if (event.type === "assignment_received") void loadMap(event.assignment.map).then(() => server.ready());
    if (event.type === "players_removed") void event.playerIds.length;
  });
  await server.register();
  const { playerId, team } = await server.consumeTicket(ticket);
  void playerId; void team;
  await server.startMatch();
  await server.submitResults(result);
  await server.deregister();
}

// Every value of the wire has a typed place for one that a newer server may send.
export const phase = (value: RoomPhase | UnknownValue): boolean => value === "unknown";
// @ts-expect-error a phase the plugin does not know
export const wrong: RoomPhase = "paused";
