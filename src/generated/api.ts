// Open Play contract generatorı ile üretilmiştir; elle değiştirmeyin.
import type * as M from "./models.js";
import type { OperationInputs } from "./operations.js";
import type { Transport, RequestOptions } from "../transport.js";
import { paginate, type PaginationOptions } from "../pagination.js";
/** Üretilen REST yüzeyi; credential ve HTTP davranışı Transport sınırındadır. */
export class CrxApi {
  #transport: Transport;
  /** Transport bağımlılığını saklar; ağ isteği göndermez. */
  constructor(transport: Transport) { this.#transport = transport; }
  /** POST /v1/clans/{clan_id}/xp: girdi doğrulanır; hata CrxError. */
  addClanXp(input: OperationInputs["addClanXp"], options?: RequestOptions): Promise<M.ClanMutationResponse> {
    return this.#transport.request("addClanXp", input, options);
  }
  /** POST /v1/characters: girdi doğrulanır; hata CrxError. */
  createCharacter(input: OperationInputs["createCharacter"], options?: RequestOptions): Promise<M.CharacterResponse> {
    return this.#transport.request("createCharacter", input, options);
  }
  /** POST /v1/clans: girdi doğrulanır; hata CrxError. */
  createClan(input: OperationInputs["createClan"], options?: RequestOptions): Promise<M.ClanMutationResponse> {
    return this.#transport.request("createClan", input, options);
  }
  /** POST /v1/clans/{clan_id}/applications: girdi doğrulanır; hata CrxError. */
  createClanApplication(input: OperationInputs["createClanApplication"], options?: RequestOptions): Promise<M.ClanMutationResponse> {
    return this.#transport.request("createClanApplication", input, options);
  }
  /** POST /v1/clans/{clan_id}/invites: girdi doğrulanır; hata CrxError. */
  createClanInvite(input: OperationInputs["createClanInvite"], options?: RequestOptions): Promise<M.ClanMutationResponse> {
    return this.#transport.request("createClanInvite", input, options);
  }
  /** POST /v1/definitions: girdi doğrulanır; hata CrxError. */
  createDefinition(input: OperationInputs["createDefinition"], options?: RequestOptions): Promise<M.CreateDefinitionResponse> {
    return this.#transport.request("createDefinition", input, options);
  }
  /** POST /v1/rules: girdi doğrulanır; hata CrxError. */
  createRule(input: OperationInputs["createRule"], options?: RequestOptions): Promise<M.RuleResponse> {
    return this.#transport.request("createRule", input, options);
  }
  /** POST /v1/traits: girdi doğrulanır; hata CrxError. */
  createTrait(input: OperationInputs["createTrait"], options?: RequestOptions): Promise<M.TraitResponse> {
    return this.#transport.request("createTrait", input, options);
  }
  /** POST /v1/webhooks: girdi doğrulanır; hata CrxError. */
  createWebhook(input: OperationInputs["createWebhook"], options?: RequestOptions): Promise<M.CreateWebhookResponse> {
    return this.#transport.request("createWebhook", input, options);
  }
  /** DELETE /v1/characters/{id}: girdi doğrulanır; hata CrxError. */
  deleteCharacter(input: OperationInputs["deleteCharacter"], options?: RequestOptions): Promise<void> {
    return this.#transport.request("deleteCharacter", input, options);
  }
  /** DELETE /v1/rules/{key}: girdi doğrulanır; hata CrxError. */
  deleteRule(input: OperationInputs["deleteRule"], options?: RequestOptions): Promise<void> {
    return this.#transport.request("deleteRule", input, options);
  }
  /** DELETE /v1/webhooks/{id}: girdi doğrulanır; hata CrxError. */
  deleteWebhook(input: OperationInputs["deleteWebhook"], options?: RequestOptions): Promise<void> {
    return this.#transport.request("deleteWebhook", input, options);
  }
  /** POST /v1/clans/{clan_id}/treasury/deposit: girdi doğrulanır; hata CrxError. */
  depositClanTreasury(input: OperationInputs["depositClanTreasury"], options?: RequestOptions): Promise<M.ClanMutationResponse> {
    return this.#transport.request("depositClanTreasury", input, options);
  }
  /** POST /v1/rules/{key}/disable: girdi doğrulanır; hata CrxError. */
  disableRule(input: OperationInputs["disableRule"], options?: RequestOptions): Promise<void> {
    return this.#transport.request("disableRule", input, options);
  }
  /** POST /v1/clans/{clan_id}/disband: girdi doğrulanır; hata CrxError. */
  disbandClan(input: OperationInputs["disbandClan"], options?: RequestOptions): Promise<M.ClanMutationResponse> {
    return this.#transport.request("disbandClan", input, options);
  }
  /** POST /v1/rules/dry-run: girdi doğrulanır; hata CrxError. */
  dryRunRule(input: OperationInputs["dryRunRule"], options?: RequestOptions): Promise<M.DryRunRuleResponse> {
    return this.#transport.request("dryRunRule", input, options);
  }
  /** POST /v1/rules/{key}/enable: girdi doğrulanır; hata CrxError. */
  enableRule(input: OperationInputs["enableRule"], options?: RequestOptions): Promise<void> {
    return this.#transport.request("enableRule", input, options);
  }
  /** POST /v1/characters/{id}/commands: girdi doğrulanır; hata CrxError. */
  executeCommand(input: OperationInputs["executeCommand"], options?: RequestOptions): Promise<M.CommandResponse> {
    return this.#transport.request("executeCommand", input, options);
  }
  /** GET /v1/characters/{id}: girdi doğrulanır; hata CrxError. */
  getCharacter(input: OperationInputs["getCharacter"], options?: RequestOptions): Promise<M.CharacterResponse> {
    return this.#transport.request("getCharacter", input, options);
  }
  /** GET /v1/characters/{id}/state: girdi doğrulanır; hata CrxError. */
  getCharacterStateAt(input: OperationInputs["getCharacterStateAt"], options?: RequestOptions): Promise<M.StateAtResponse> {
    return this.#transport.request("getCharacterStateAt", input, options);
  }
  /** GET /v1/characters/{id}/stats: girdi doğrulanır; hata CrxError. */
  getCharacterStats(input: OperationInputs["getCharacterStats"], options?: RequestOptions): Promise<M.CharacterStatsResponse> {
    return this.#transport.request("getCharacterStats", input, options);
  }
  /** GET /v1/characters/{id}/timeline: girdi doğrulanır; hata CrxError. */
  getCharacterTimeline(input: OperationInputs["getCharacterTimeline"], options?: RequestOptions): Promise<M.TimelineResponse> {
    return this.#transport.request("getCharacterTimeline", input, options);
  }
  /** getCharacterTimeline sayfalarını dolaşır; döngü/limit sessiz kesilmez. */
  iterateGetCharacterTimeline(input: OperationInputs["getCharacterTimeline"], options: PaginationOptions = {}): AsyncGenerator<M.TimelineItemDto> {
    return paginate((cursor) => this.getCharacterTimeline({ ...input, query: { ...input.query, ...(cursor === undefined ? {} : { cursor }) } }, options), input.query?.cursor, options);
  }
  /** GET /v1/clans/{clan_id}: girdi doğrulanır; hata CrxError. */
  getClan(input: OperationInputs["getClan"], options?: RequestOptions): Promise<M.ClanResponse> {
    return this.#transport.request("getClan", input, options);
  }
  /** GET /v1/clan-applications/{application_id}: girdi doğrulanır; hata CrxError. */
  getClanApplication(input: OperationInputs["getClanApplication"], options?: RequestOptions): Promise<M.ClanApplicationResponse> {
    return this.#transport.request("getClanApplication", input, options);
  }
  /** GET /v1/clan-invites/{invite_id}: girdi doğrulanır; hata CrxError. */
  getClanInvite(input: OperationInputs["getClanInvite"], options?: RequestOptions): Promise<M.ClanInviteResponse> {
    return this.#transport.request("getClanInvite", input, options);
  }
  /** GET /v1/clan-settings: girdi doğrulanır; hata CrxError. */
  getClanSettings(input: OperationInputs["getClanSettings"] = {}, options?: RequestOptions): Promise<M.ClanSettingsResponse> {
    return this.#transport.request("getClanSettings", input, options);
  }
  /** GET /v1/definitions/{key}: girdi doğrulanır; hata CrxError. */
  getDefinition(input: OperationInputs["getDefinition"], options?: RequestOptions): Promise<M.DefinitionResponse> {
    return this.#transport.request("getDefinition", input, options);
  }
  /** GET /v1/level-curves/{key}: girdi doğrulanır; hata CrxError. */
  getLevelCurve(input: OperationInputs["getLevelCurve"], options?: RequestOptions): Promise<M.CurveResponse> {
    return this.#transport.request("getLevelCurve", input, options);
  }
  /** GET /v1/rules/{key}: girdi doğrulanır; hata CrxError. */
  getRule(input: OperationInputs["getRule"], options?: RequestOptions): Promise<M.RuleVersionResponse> {
    return this.#transport.request("getRule", input, options);
  }
  /** GET /v1/webhooks/{id}: girdi doğrulanır; hata CrxError. */
  getWebhook(input: OperationInputs["getWebhook"], options?: RequestOptions): Promise<M.WebhookResponse> {
    return this.#transport.request("getWebhook", input, options);
  }
  /** POST /v1/clans/{clan_id}/members/kick: girdi doğrulanır; hata CrxError. */
  kickClanMember(input: OperationInputs["kickClanMember"], options?: RequestOptions): Promise<M.ClanMutationResponse> {
    return this.#transport.request("kickClanMember", input, options);
  }
  /** POST /v1/clans/{clan_id}/leave: girdi doğrulanır; hata CrxError. */
  leaveClan(input: OperationInputs["leaveClan"], options?: RequestOptions): Promise<M.ClanMutationResponse> {
    return this.#transport.request("leaveClan", input, options);
  }
  /** GET /v1/characters/{id}/events: girdi doğrulanır; hata CrxError. */
  listCharacterEvents(input: OperationInputs["listCharacterEvents"], options?: RequestOptions): Promise<M.EventPageResponse> {
    return this.#transport.request("listCharacterEvents", input, options);
  }
  /** listCharacterEvents sayfalarını dolaşır; döngü/limit sessiz kesilmez. */
  iterateListCharacterEvents(input: OperationInputs["listCharacterEvents"], options: PaginationOptions = {}): AsyncGenerator<M.EventDto> {
    return paginate((cursor) => this.listCharacterEvents({ ...input, query: { ...input.query, ...(cursor === undefined ? {} : { cursor }) } }, options), input.query?.cursor, options);
  }
  /** GET /v1/characters: girdi doğrulanır; hata CrxError. */
  listCharacters(input: OperationInputs["listCharacters"] = {}, options?: RequestOptions): Promise<M.CharacterListResponse> {
    return this.#transport.request("listCharacters", input, options);
  }
  /** listCharacters sayfalarını dolaşır; döngü/limit sessiz kesilmez. */
  iterateListCharacters(input: OperationInputs["listCharacters"] = {}, options: PaginationOptions = {}): AsyncGenerator<M.CharacterResponse> {
    return paginate((cursor) => this.listCharacters({ ...input, query: { ...input.query, ...(cursor === undefined ? {} : { cursor }) } }, options), input.query?.cursor, options);
  }
  /** GET /v1/clans: girdi doğrulanır; hata CrxError. */
  listClans(input: OperationInputs["listClans"] = {}, options?: RequestOptions): Promise<M.ClanListResponse> {
    return this.#transport.request("listClans", input, options);
  }
  /** GET /v1/rules: girdi doğrulanır; hata CrxError. */
  listRules(input: OperationInputs["listRules"] = {}, options?: RequestOptions): Promise<M.RuleListResponse> {
    return this.#transport.request("listRules", input, options);
  }
  /** listRules sayfalarını dolaşır; döngü/limit sessiz kesilmez. */
  iterateListRules(input: OperationInputs["listRules"] = {}, options: PaginationOptions = {}): AsyncGenerator<M.RuleResponse> {
    return paginate((cursor) => this.listRules({ ...input, query: { ...input.query, ...(cursor === undefined ? {} : { cursor }) } }, options), input.query?.cursor, options);
  }
  /** GET /v1/webhooks: girdi doğrulanır; hata CrxError. */
  listWebhooks(input: OperationInputs["listWebhooks"] = {}, options?: RequestOptions): Promise<M.WebhookListResponse> {
    return this.#transport.request("listWebhooks", input, options);
  }
  /** listWebhooks sayfalarını dolaşır; döngü/limit sessiz kesilmez. */
  iterateListWebhooks(input: OperationInputs["listWebhooks"] = {}, options: PaginationOptions = {}): AsyncGenerator<M.WebhookResponse> {
    return paginate((cursor) => this.listWebhooks({ ...input, query: { ...input.query, ...(cursor === undefined ? {} : { cursor }) } }, options), input.query?.cursor, options);
  }
  /** POST /v1/clan-applications/{application_id}/resolve: girdi doğrulanır; hata CrxError. */
  resolveClanApplication(input: OperationInputs["resolveClanApplication"], options?: RequestOptions): Promise<M.ClanMutationResponse> {
    return this.#transport.request("resolveClanApplication", input, options);
  }
  /** POST /v1/clan-invites/{invite_id}/respond: girdi doğrulanır; hata CrxError. */
  respondClanInvite(input: OperationInputs["respondClanInvite"], options?: RequestOptions): Promise<M.ClanMutationResponse> {
    return this.#transport.request("respondClanInvite", input, options);
  }
  /** POST /v1/clans/{clan_id}/members/role: girdi doğrulanır; hata CrxError. */
  setClanMemberRole(input: OperationInputs["setClanMemberRole"], options?: RequestOptions): Promise<M.ClanMutationResponse> {
    return this.#transport.request("setClanMemberRole", input, options);
  }
  /** POST /v1/clans/{clan_id}/leadership: girdi doğrulanır; hata CrxError. */
  transferClanLeadership(input: OperationInputs["transferClanLeadership"], options?: RequestOptions): Promise<M.ClanMutationResponse> {
    return this.#transport.request("transferClanLeadership", input, options);
  }
  /** PATCH /v1/clans/{clan_id}: girdi doğrulanır; hata CrxError. */
  updateClan(input: OperationInputs["updateClan"], options?: RequestOptions): Promise<M.ClanMutationResponse> {
    return this.#transport.request("updateClan", input, options);
  }
  /** PATCH /v1/clan-settings: girdi doğrulanır; hata CrxError. */
  updateClanSettings(input: OperationInputs["updateClanSettings"], options?: RequestOptions): Promise<M.ClanMutationResponse> {
    return this.#transport.request("updateClanSettings", input, options);
  }
  /** POST /v1/level-curves: girdi doğrulanır; hata CrxError. */
  upsertLevelCurve(input: OperationInputs["upsertLevelCurve"], options?: RequestOptions): Promise<M.CurveResponse> {
    return this.#transport.request("upsertLevelCurve", input, options);
  }
  /** POST /v1/clans/{clan_id}/treasury/withdraw: girdi doğrulanır; hata CrxError. */
  withdrawClanTreasury(input: OperationInputs["withdrawClanTreasury"], options?: RequestOptions): Promise<M.ClanMutationResponse> {
    return this.#transport.request("withdrawClanTreasury", input, options);
  }
}
