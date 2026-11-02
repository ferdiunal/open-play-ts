// Open Play contract generatorı ile üretilmiştir; elle değiştirmeyin.
import type { JsonValue } from "../json.js";
export type { JsonValue } from "../json.js";
/** AddClanXpRequest: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type AddClanXpRequest = { readonly "amount": bigint; };
/** AttrSpec: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type AttrSpec = { readonly "default": JsonValue; readonly "max": (bigint | null); readonly "min": (bigint | null); readonly "soft_cap"?: SoftCapSpec; readonly "type": FieldType; };
/** AttrSpecInput: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type AttrSpecInput = { readonly "default"?: JsonValue; readonly "max"?: (bigint | null); readonly "min"?: (bigint | null); readonly "soft_cap"?: ({ readonly "beyond": bigint; readonly "threshold": bigint; } | null); readonly "type": FieldType; };
/** CharacterListResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type CharacterListResponse = { readonly "items": ReadonlyArray<CharacterResponse>; readonly "next_cursor": (string | null); };
/** CharacterResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type CharacterResponse = { readonly "created_at": string; readonly "definition": string; readonly "definition_version": bigint; readonly "external_id": (string | null); readonly "id": string; readonly "level": (number | null); readonly "state": CharacterState; readonly "version": bigint; };
/** CharacterState: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type CharacterState = { readonly "abilities": ReadonlyArray<string>; readonly "attributes": Readonly<Record<string, JsonValue>>; readonly "custom": JsonValue; readonly "flags": Readonly<Record<string, boolean>>; readonly "progression": Progression; readonly "resources": Readonly<Record<string, JsonValue>>; };
/** CharacterStatsResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type CharacterStatsResponse = { readonly "breakdown": Readonly<Record<string, ReadonlyArray<StepDto>>>; readonly "effective": Readonly<Record<string, bigint>>; readonly "id": string; readonly "version": bigint; };
/** Clan: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type Clan = { readonly "created_at_ms": bigint; readonly "environment_id": string; readonly "highest_level_reached": number; readonly "id": string; readonly "leader_player_id": string; readonly "members": ReadonlyArray<ClanMember>; readonly "name": string; readonly "name_key": string; readonly "state": "active" | "disbanded"; readonly "tag": string; readonly "updated_at_ms": bigint; readonly "xp": bigint; };
/** ClanActorRequest: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ClanActorRequest = { readonly "actor_player_id": string; };
/** ClanApplication: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ClanApplication = { readonly "applicant_player_id": string; readonly "clan_id": string; readonly "created_at_ms": bigint; readonly "expires_at_ms": bigint; readonly "id": string; readonly "responded_at_ms": (bigint | null); readonly "response_actor_id": (string | null); readonly "state": "pending" | "accepted" | "rejected" | "cancelled" | "expired"; };
/** ClanApplicationResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ClanApplicationResponse = { readonly "application": ClanApplication; };
/** ClanInvite: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ClanInvite = { readonly "clan_id": string; readonly "created_at_ms": bigint; readonly "expires_at_ms": bigint; readonly "id": string; readonly "invitee_player_id": string; readonly "inviter_player_id": string; readonly "responded_at_ms": (bigint | null); readonly "state": "pending" | "accepted" | "declined" | "revoked" | "expired"; };
/** ClanInviteResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ClanInviteResponse = { readonly "invite": ClanInvite; };
/** ClanListResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ClanListResponse = { readonly "clans": ReadonlyArray<Clan>; };
/** ClanMember: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ClanMember = { readonly "id": string; readonly "joined_at_ms": bigint; readonly "left_at_ms": (bigint | null); readonly "player_id": string; readonly "role": "leader" | "officer" | "member"; };
/** ClanMutationResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ClanMutationResponse = ({ readonly "clan": Clan; readonly "replayed": boolean; readonly "type": "clan"; } | { readonly "invite": ClanInvite; readonly "replayed": boolean; readonly "type": "invite"; } | { readonly "application": ClanApplication; readonly "replayed": boolean; readonly "type": "application"; } | { readonly "replayed": boolean; readonly "settings": ClanSettings; readonly "type": "settings"; } | { readonly "replayed": boolean; readonly "treasury": ClanTreasuryTransfer; readonly "type": "treasury"; } | { readonly "replayed": boolean; readonly "type": "xp"; readonly "xp": ClanXp; });
/** ClanResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ClanResponse = { readonly "clan": Clan; };
/** ClanSettings: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ClanSettings = { readonly "created_at_ms": bigint; readonly "environment_id": string; readonly "level_curve_key": string; readonly "max_members": number; readonly "officer_can_withdraw": boolean; readonly "request_ttl_seconds": bigint; readonly "updated_at_ms": bigint; };
/** ClanSettingsResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ClanSettingsResponse = { readonly "settings": ClanSettings; };
/** ClanTargetRequest: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ClanTargetRequest = { readonly "actor_player_id": string; readonly "target_player_id": string; };
/** ClanTreasuryRequest: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ClanTreasuryRequest = { readonly "actor_player_id": string; readonly "amount": bigint; readonly "currency_id": string; };
/** ClanTreasuryTransfer: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ClanTreasuryTransfer = { readonly "actor_player_id": string; readonly "amount": bigint; readonly "clan_balance": bigint; readonly "clan_id": string; readonly "clan_wallet_id": string; readonly "currency_id": string; readonly "kind": "deposit" | "withdraw"; readonly "player_balance": bigint; readonly "player_wallet_id": string; readonly "tx_id": string; };
/** ClanXp: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ClanXp = { readonly "clan": Clan; readonly "curve_key": string; readonly "curve_version": number; readonly "new_effective_level": number; readonly "new_xp": bigint; readonly "old_effective_level": number; readonly "old_xp": bigint; };
/** Command: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type Command = ({ readonly "key": string; readonly "type": "set_flag"; readonly "value": boolean; } | { readonly "key": string; readonly "type": "set_attribute"; readonly "value": bigint; } | { readonly "delta": bigint; readonly "key": string; readonly "type": "add_resource"; } | { readonly "expires_at"?: (bigint | null); readonly "operation": ModifierOp; readonly "priority"?: (number | null); readonly "source_id": string; readonly "source_kind": SourceKind; readonly "stat": string; readonly "type": "add_modifier"; readonly "value": bigint; } | { readonly "source_id": string; readonly "source_kind": SourceKind; readonly "type": "remove_modifier"; } | { readonly "amount": bigint; readonly "type": "add_xp"; } | { readonly "to_version": bigint; readonly "type": "rollback"; });
/** CommandResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type CommandResponse = { readonly "events": ReadonlyArray<EventDto>; readonly "id": string; readonly "replayed": boolean; readonly "state": CharacterState; readonly "version": bigint; };
/** CreateCharacterRequest: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type CreateCharacterRequest = { readonly "allocation"?: Readonly<Record<string, bigint>>; readonly "custom"?: JsonValue; readonly "definition": string; readonly "external_id"?: (string | null); readonly "seed"?: (bigint | null); };
/** CreateClanApplicationRequest: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type CreateClanApplicationRequest = { readonly "applicant_player_id": string; };
/** CreateClanInviteRequest: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type CreateClanInviteRequest = { readonly "invitee_player_id": string; readonly "inviter_player_id": string; };
/** CreateClanRequest: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type CreateClanRequest = { readonly "leader_player_id": string; readonly "name": string; readonly "tag": string; };
/** CreateDefinitionResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type CreateDefinitionResponse = { readonly "key": string; readonly "version": bigint; };
/** CreateRuleRequest: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type CreateRuleRequest = { readonly "actions": ReadonlyArray<RuleActionInput>; readonly "condition": string; readonly "key": string; readonly "priority"?: number; readonly "trigger_type": "flag_set" | "attribute_set" | "resource_changed" | "modifier_added" | "modifiers_removed" | "xp_added" | "level_up" | "ability_unlocked" | "event_emitted" | "character_rolled_back"; };
/** CreateWebhookRequest: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type CreateWebhookRequest = { readonly "event_types"?: ReadonlyArray<"flag_set" | "attribute_set" | "resource_changed" | "modifier_added" | "modifiers_removed" | "xp_added" | "level_up" | "ability_unlocked" | "event_emitted" | "character_rolled_back" | "store_page_created" | "store_page_updated" | "store_page_deleted" | "store_pages_reordered" | "store_listing_created" | "store_listing_updated" | "store_listing_deleted" | "store_listings_reordered" | "store_purchase_initiated" | "store_payment_started" | "store_purchase_completed" | "store_reservation_cancelled" | "reward_granted">; readonly "url": string; };
/** CreateWebhookResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type CreateWebhookResponse = { readonly "created_at": string; readonly "enabled": boolean; readonly "event_types": ReadonlyArray<"flag_set" | "attribute_set" | "resource_changed" | "modifier_added" | "modifiers_removed" | "xp_added" | "level_up" | "ability_unlocked" | "event_emitted" | "character_rolled_back" | "store_page_created" | "store_page_updated" | "store_page_deleted" | "store_pages_reordered" | "store_listing_created" | "store_listing_updated" | "store_listing_deleted" | "store_listings_reordered" | "store_purchase_initiated" | "store_payment_started" | "store_purchase_completed" | "store_reservation_cancelled" | "reward_granted">; readonly "id": string; readonly "secret": string; readonly "url": string; };
/** CreationMode: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type CreationMode = "defaults" | "point_buy" | "roll";
/** CreationSpecInput: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type CreationSpecInput = ({ readonly "allocatable"?: ReadonlyArray<string>; readonly "max_per_stat"?: (bigint | null); readonly "min_per_stat"?: (bigint | null); readonly "mode"?: CreationMode; readonly "points"?: (bigint | null); } | null);
/** CurveResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type CurveResponse = { readonly "curve": CurveSpec; readonly "key": string; readonly "version": number; };
/** CurveSpec: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type CurveSpec = ({ readonly "thresholds": ReadonlyArray<bigint>; readonly "type": "table"; } | { readonly "segments": ReadonlyArray<Segment>; readonly "type": "piecewise"; } | { readonly "constant": bigint; readonly "linear": bigint; readonly "max_level": number; readonly "quad": bigint; readonly "type": "formula"; });
/** DefinitionDto: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type DefinitionDto = { readonly "creation"?: CreationSpecInput; readonly "key": string; readonly "overrides"?: Readonly<Record<string, JsonValue>>; readonly "progression"?: ProgressionSpecInput; readonly "traits"?: ReadonlyArray<string>; };
/** DefinitionResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type DefinitionResponse = { readonly "current_version": bigint; readonly "key": string; readonly "resolved": ResolvedSchema; };
/** DerivedSpec: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type DerivedSpec = { readonly "expr": string; };
/** DomainEvent: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type DomainEvent = ({ readonly "key": string; readonly "type": "flag_set"; readonly "value": boolean; } | { readonly "key": string; readonly "type": "attribute_set"; readonly "value": bigint; } | { readonly "delta": bigint; readonly "key": string; readonly "new_value": bigint; readonly "type": "resource_changed"; } | { readonly "expires_at": (bigint | null); readonly "operation": ModifierOp; readonly "priority": number; readonly "source_id": string; readonly "source_kind": SourceKind; readonly "stat": string; readonly "type": "modifier_added"; readonly "value": bigint; } | { readonly "source_id": string; readonly "source_kind": SourceKind; readonly "type": "modifiers_removed"; } | { readonly "amount": bigint; readonly "curve_key": string; readonly "curve_version": number; readonly "new_total": bigint; readonly "type": "xp_added"; } | { readonly "from": number; readonly "rewards": ReadonlyArray<Reward>; readonly "to": number; readonly "type": "level_up"; } | { readonly "ability": string; readonly "type": "ability_unlocked"; } | { readonly "event_key": string; readonly "type": "event_emitted"; } | { readonly "modifiers": ReadonlyArray<ModifierRecord>; readonly "to_version": bigint; readonly "type": "character_rolled_back"; });
/** DryRunRuleRequest: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type DryRunRuleRequest = { readonly "actions": ReadonlyArray<RuleActionInput>; readonly "character_id": string; readonly "condition": string; };
/** DryRunRuleResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type DryRunRuleResponse = { readonly "condition_result": (boolean | null); readonly "node_cost": bigint; readonly "warnings": ReadonlyArray<string>; readonly "would_grant"?: ReadonlyArray<RewardWhat>; readonly "would_produce_events": ReadonlyArray<DomainEvent>; };
/** EventDto: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type EventDto = { readonly "created_at": string; readonly "id": string; readonly "payload": DomainEvent; readonly "seq": bigint; readonly "type": "flag_set" | "attribute_set" | "resource_changed" | "modifier_added" | "modifiers_removed" | "xp_added" | "level_up" | "ability_unlocked" | "event_emitted" | "character_rolled_back"; };
/** EventPageResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type EventPageResponse = { readonly "items": ReadonlyArray<EventDto>; readonly "next_cursor": (string | null); };
/** FieldType: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type FieldType = "int" | "bool" | "string" | "enum" | "list" | "map" | "ref" | "timestamp";
/** LevelRewards: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type LevelRewards = { readonly "at_level": Readonly<Record<string, ReadonlyArray<Reward>>>; readonly "every_level": ReadonlyArray<Reward>; };
/** LevelRewardsInput: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type LevelRewardsInput = { readonly "at_level"?: Readonly<Record<string, ReadonlyArray<Reward>>>; readonly "every_level"?: ReadonlyArray<Reward>; };
/** ModifierOp: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ModifierOp = "flat_add" | "flat_sub" | "percent_add" | "percent_mul" | "clamp";
/** ModifierRecord: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ModifierRecord = { readonly "expires_at": (bigint | null); readonly "operation": ModifierOp; readonly "priority": number; readonly "source_id": string; readonly "source_kind": SourceKind; readonly "stat": string; readonly "value": bigint; };
/** Progression: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type Progression = { readonly "granted_rewards": ReadonlyArray<string>; readonly "highest_level": number; readonly "level": number; readonly "xp": bigint; };
/** ProgressionSpec: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ProgressionSpec = { readonly "curve": string; readonly "never_delevel": boolean; readonly "rewards": LevelRewards; };
/** ProgressionSpecInput: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ProgressionSpecInput = ({ readonly "curve": string; readonly "never_delevel"?: boolean; readonly "rewards"?: LevelRewardsInput; } | null);
/** ResolveClanApplicationRequest: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ResolveClanApplicationRequest = { readonly "actor_player_id": string; readonly "decision": "accept" | "reject" | "cancel" | "expire"; };
/** ResolvedSchema: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ResolvedSchema = { readonly "attributes": Readonly<Record<string, AttrSpec>>; readonly "derived": Readonly<Record<string, DerivedSpec>>; readonly "progression"?: ProgressionSpec; readonly "resources": Readonly<Record<string, ResourceSpec>>; };
/** ResourceSpec: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ResourceSpec = { readonly "default": JsonValue; readonly "max_expr": (string | null); readonly "on_zero": (string | null); readonly "regen_per_minute": (bigint | null); readonly "type": FieldType; };
/** ResourceSpecInput: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type ResourceSpecInput = { readonly "default"?: JsonValue; readonly "max_expr"?: (string | null); readonly "on_zero"?: (string | null); readonly "regen_per_minute"?: (bigint | null); readonly "type": FieldType; };
/** RespondClanInviteRequest: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type RespondClanInviteRequest = { readonly "actor_player_id": string; readonly "decision": "accept" | "decline" | "revoke" | "expire"; };
/** Reward: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type Reward = ({ readonly "stat": string; readonly "type": "add_stat"; readonly "value": bigint; } | { readonly "amount": bigint; readonly "resource": string; readonly "type": "add_resource"; } | { readonly "ability": string; readonly "type": "unlock_ability"; } | { readonly "event_key": string; readonly "type": "emit_event"; });
/** RewardWhat: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type RewardWhat = ({ readonly "amount": bigint; readonly "key": string; readonly "type": "currency"; } | { readonly "key": string; readonly "type": "table"; });
/** RuleAction: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type RuleAction = ({ readonly "delta": bigint; readonly "key": string; readonly "type": "add_stat"; } | { readonly "delta": bigint; readonly "key": string; readonly "type": "add_resource"; } | { readonly "key": string; readonly "type": "set_flag"; readonly "value": boolean; } | { readonly "expires_at": (bigint | null); readonly "operation": ModifierOp; readonly "priority": (number | null); readonly "source_id": string; readonly "source_kind": SourceKind; readonly "stat": string; readonly "type": "add_modifier"; readonly "value": bigint; } | { readonly "source_id": string; readonly "source_kind": SourceKind; readonly "type": "remove_modifier"; } | { readonly "type": "grant_reward"; readonly "what": RewardWhat; });
/** RuleActionInput: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type RuleActionInput = ({ readonly "delta": bigint; readonly "key": string; readonly "type": "add_stat"; } | { readonly "delta": bigint; readonly "key": string; readonly "type": "add_resource"; } | { readonly "key": string; readonly "type": "set_flag"; readonly "value": boolean; } | { readonly "expires_at"?: (bigint | null); readonly "operation": ModifierOp; readonly "priority"?: (number | null); readonly "source_id": string; readonly "source_kind": SourceKind; readonly "stat": string; readonly "type": "add_modifier"; readonly "value": bigint; } | { readonly "source_id": string; readonly "source_kind": SourceKind; readonly "type": "remove_modifier"; } | { readonly "type": "grant_reward"; readonly "what": RewardWhat; });
/** RuleListResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type RuleListResponse = { readonly "items": ReadonlyArray<RuleResponse>; readonly "next_cursor": (string | null); };
/** RuleResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type RuleResponse = { readonly "created_at": string; readonly "current_version": number; readonly "enabled": boolean; readonly "key": string; };
/** RuleVersionResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type RuleVersionResponse = { readonly "actions": ReadonlyArray<RuleAction>; readonly "condition": string; readonly "key": string; readonly "priority": number; readonly "trigger_type": "flag_set" | "attribute_set" | "resource_changed" | "modifier_added" | "modifiers_removed" | "xp_added" | "level_up" | "ability_unlocked" | "event_emitted" | "character_rolled_back"; readonly "version": number; };
/** Segment: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type Segment = { readonly "per_level_xp": bigint; readonly "until_level": number; };
/** SetClanMemberRoleRequest: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type SetClanMemberRoleRequest = { readonly "actor_player_id": string; readonly "role": "leader" | "officer" | "member"; readonly "target_player_id": string; };
/** SoftCapSpec: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type SoftCapSpec = { readonly "beyond": bigint; readonly "threshold": bigint; };
/** SourceKind: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type SourceKind = "item" | "buff" | "skill" | "curse" | "quest";
/** StatStage: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type StatStage = "flat_add" | "flat_sub" | "percent_add" | "percent_mul" | "clamp" | "soft_cap";
/** StateAtResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type StateAtResponse = { readonly "as_of": string; readonly "base_seq": bigint; readonly "id": string; readonly "modifiers": ReadonlyArray<ModifierRecord>; readonly "replayed_events": bigint; readonly "state": JsonValue; };
/** StepDto: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type StepDto = { readonly "delta": bigint; readonly "label": string; readonly "running": bigint; readonly "stage": StatStage; };
/** TimelineItemDto: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type TimelineItemDto = { readonly "created_at": string; readonly "seq": bigint; readonly "summary": string; readonly "type": "flag_set" | "attribute_set" | "resource_changed" | "modifier_added" | "modifiers_removed" | "xp_added" | "level_up" | "ability_unlocked" | "event_emitted" | "character_rolled_back"; };
/** TimelineResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type TimelineResponse = { readonly "items": ReadonlyArray<TimelineItemDto>; readonly "next_cursor": (string | null); };
/** Trait: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type Trait = { readonly "attributes"?: Readonly<Record<string, AttrSpecInput>>; readonly "derived"?: Readonly<Record<string, DerivedSpec>>; readonly "key": string; readonly "resources"?: Readonly<Record<string, ResourceSpecInput>>; readonly "version"?: number; };
/** TraitResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type TraitResponse = { readonly "key": string; readonly "version": bigint; };
/** UpdateClanRequest: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type UpdateClanRequest = { readonly "actor_player_id": string; readonly "name": string; readonly "tag": string; };
/** UpdateClanSettingsRequest: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type UpdateClanSettingsRequest = { readonly "level_curve_key": string; readonly "max_members": number; readonly "officer_can_withdraw": boolean; readonly "request_ttl_seconds": bigint; };
/** UpsertCurveRequest: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type UpsertCurveRequest = { readonly "curve": CurveSpec; readonly "key": string; };
/** WebhookListResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type WebhookListResponse = { readonly "items": ReadonlyArray<WebhookResponse>; readonly "next_cursor": (string | null); };
/** WebhookResponse: Rust tel sözleşmesi; 64-bit tamsayılar bigint. */
export type WebhookResponse = { readonly "created_at": string; readonly "enabled": boolean; readonly "event_types": ReadonlyArray<"flag_set" | "attribute_set" | "resource_changed" | "modifier_added" | "modifiers_removed" | "xp_added" | "level_up" | "ability_unlocked" | "event_emitted" | "character_rolled_back" | "store_page_created" | "store_page_updated" | "store_page_deleted" | "store_pages_reordered" | "store_listing_created" | "store_listing_updated" | "store_listing_deleted" | "store_listings_reordered" | "store_purchase_initiated" | "store_payment_started" | "store_purchase_completed" | "store_reservation_cancelled" | "reward_granted">; readonly "id": string; readonly "url": string; };
/** Runtime codec için şema adı → sonuç tipi eşlemesi. */
export interface Models {
  readonly "AddClanXpRequest": AddClanXpRequest;
  readonly "AttrSpec": AttrSpec;
  readonly "AttrSpecInput": AttrSpecInput;
  readonly "CharacterListResponse": CharacterListResponse;
  readonly "CharacterResponse": CharacterResponse;
  readonly "CharacterState": CharacterState;
  readonly "CharacterStatsResponse": CharacterStatsResponse;
  readonly "Clan": Clan;
  readonly "ClanActorRequest": ClanActorRequest;
  readonly "ClanApplication": ClanApplication;
  readonly "ClanApplicationResponse": ClanApplicationResponse;
  readonly "ClanInvite": ClanInvite;
  readonly "ClanInviteResponse": ClanInviteResponse;
  readonly "ClanListResponse": ClanListResponse;
  readonly "ClanMember": ClanMember;
  readonly "ClanMutationResponse": ClanMutationResponse;
  readonly "ClanResponse": ClanResponse;
  readonly "ClanSettings": ClanSettings;
  readonly "ClanSettingsResponse": ClanSettingsResponse;
  readonly "ClanTargetRequest": ClanTargetRequest;
  readonly "ClanTreasuryRequest": ClanTreasuryRequest;
  readonly "ClanTreasuryTransfer": ClanTreasuryTransfer;
  readonly "ClanXp": ClanXp;
  readonly "Command": Command;
  readonly "CommandResponse": CommandResponse;
  readonly "CreateCharacterRequest": CreateCharacterRequest;
  readonly "CreateClanApplicationRequest": CreateClanApplicationRequest;
  readonly "CreateClanInviteRequest": CreateClanInviteRequest;
  readonly "CreateClanRequest": CreateClanRequest;
  readonly "CreateDefinitionResponse": CreateDefinitionResponse;
  readonly "CreateRuleRequest": CreateRuleRequest;
  readonly "CreateWebhookRequest": CreateWebhookRequest;
  readonly "CreateWebhookResponse": CreateWebhookResponse;
  readonly "CreationMode": CreationMode;
  readonly "CreationSpecInput": CreationSpecInput;
  readonly "CurveResponse": CurveResponse;
  readonly "CurveSpec": CurveSpec;
  readonly "DefinitionDto": DefinitionDto;
  readonly "DefinitionResponse": DefinitionResponse;
  readonly "DerivedSpec": DerivedSpec;
  readonly "DomainEvent": DomainEvent;
  readonly "DryRunRuleRequest": DryRunRuleRequest;
  readonly "DryRunRuleResponse": DryRunRuleResponse;
  readonly "EventDto": EventDto;
  readonly "EventPageResponse": EventPageResponse;
  readonly "FieldType": FieldType;
  readonly "JsonValue": JsonValue;
  readonly "LevelRewards": LevelRewards;
  readonly "LevelRewardsInput": LevelRewardsInput;
  readonly "ModifierOp": ModifierOp;
  readonly "ModifierRecord": ModifierRecord;
  readonly "Progression": Progression;
  readonly "ProgressionSpec": ProgressionSpec;
  readonly "ProgressionSpecInput": ProgressionSpecInput;
  readonly "ResolveClanApplicationRequest": ResolveClanApplicationRequest;
  readonly "ResolvedSchema": ResolvedSchema;
  readonly "ResourceSpec": ResourceSpec;
  readonly "ResourceSpecInput": ResourceSpecInput;
  readonly "RespondClanInviteRequest": RespondClanInviteRequest;
  readonly "Reward": Reward;
  readonly "RewardWhat": RewardWhat;
  readonly "RuleAction": RuleAction;
  readonly "RuleActionInput": RuleActionInput;
  readonly "RuleListResponse": RuleListResponse;
  readonly "RuleResponse": RuleResponse;
  readonly "RuleVersionResponse": RuleVersionResponse;
  readonly "Segment": Segment;
  readonly "SetClanMemberRoleRequest": SetClanMemberRoleRequest;
  readonly "SoftCapSpec": SoftCapSpec;
  readonly "SourceKind": SourceKind;
  readonly "StatStage": StatStage;
  readonly "StateAtResponse": StateAtResponse;
  readonly "StepDto": StepDto;
  readonly "TimelineItemDto": TimelineItemDto;
  readonly "TimelineResponse": TimelineResponse;
  readonly "Trait": Trait;
  readonly "TraitResponse": TraitResponse;
  readonly "UpdateClanRequest": UpdateClanRequest;
  readonly "UpdateClanSettingsRequest": UpdateClanSettingsRequest;
  readonly "UpsertCurveRequest": UpsertCurveRequest;
  readonly "WebhookListResponse": WebhookListResponse;
  readonly "WebhookResponse": WebhookResponse;
}
