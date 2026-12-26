/**
 * Multiplayer building blocks: matchmaking, rooms, the relay room of a match without a server, and the tools that make a
 * line look good (clock, smoothing, link quality) or bad (link simulator).
 */
export { CrxError, ErrorKind } from "./error.js";
export type { JsonValue } from "./json.js";
export type { RequestOptions } from "./transport.js";
export type { RealtimeClock, RealtimeWebSocket, RealtimeWebSocketFactory } from "./realtime.js";

export { createMatchClient, MATCH_POLL_INTERVAL_MS } from "./match-client.js";
export type {
  CurrentMatch, MatchAcceptance, MatchClient, MatchClientOptions, MatchEndpoint, MatchEvent, MatchHistoryItem, MatchHistoryPage, MatchLadder,
  MatchLadderEntry, MatchParty, MatchQueue, MatchQueueEntry, MatchRating, MatchReward, MatchRosterEntry, MatchSessionSummary, MatchSnapshot,
  MatchTicket, PlayerReportInput,
} from "./match-client.js";
export type { MatchPlayer } from "./match-caller.js";

export { createRoomClient, ROOM_HEARTBEAT_INTERVAL_MS, ROOM_HEARTBEAT_NOW_MIN_INTERVAL_MS, ROOM_SEAT_WATCH_INTERVAL_MS } from "./match-rooms.js";
export type {
  JoinedRoom, QuickRoom, RoomClient, RoomClientOptions, RoomCreateInput, RoomDetail, RoomEvent, RoomHeartbeatOptions, RoomJoinInput, RoomListFilter,
  RoomPage, RoomQuickJoinInput, RoomScenes, RoomSeat, RoomSeatKeeper, RoomSeats, RoomSummary,
} from "./match-rooms.js";

export { createRelayRoom, RELAY_MAX_BODY_BYTES, RELAY_SILENCE_MS } from "./relay-room.js";
export type { RelayRoom, RelayRoomEvent, RelayRoomOptions, RelayRoomTarget } from "./relay-room.js";

export {
  BOT_DIFFICULTIES, MATCH_OUTCOMES, MATCH_SESSION_STATES, PLAYER_MATCH_STATES, PLAYER_RESULTS, REPORT_CATEGORIES, REWARD_STATUSES, ROOM_PHASES, UNKNOWN_VALUE,
} from "./match-wire.js";
export type {
  BotDifficulty, MatchOutcome, MatchResult, MatchSessionState, PlayerMatchState, PlayerReport, PlayerResult, PlayerStats, ReportCategory, RewardStatus,
  RoomPhase, TeamScore, UnknownValue,
} from "./match-wire.js";

export { createNetClock } from "./net-clock.js";
export type { NetClock, NetClockOptions } from "./net-clock.js";
export { createSmoothing } from "./smoothing.js";
export type { Smoothing } from "./smoothing.js";
export { createLinkMeter, LINK_QUALITIES, linkQualityOf } from "./link-meter.js";
export type { LinkMeter, LinkMeterOptions, LinkQuality, LinkStatus, LinkTraffic } from "./link-meter.js";
export { createSimulatedLink } from "./simulated-link.js";
export type { SimulatedLinkOptions, SimulatedLinkSettings } from "./simulated-link.js";
