import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTicketVerifier, parseMatchSecret, TICKET_FAILURES, verifyMatchTicket } from '../dist/server.js';

const { context, cases } = JSON.parse(readFileSync(new URL('../contract/match-ticket.json', import.meta.url), 'utf8'));
const secret = parseMatchSecret(context.match_secret_hex);
const expected = { secret, serverId: context.server_id, sessionId: context.session_id, environmentId: context.environment_id, nowMs: Number(context.now_ms) };
const valid = cases.find(({ expect }) => expect.ok).ticket;

test('every shared ticket is accepted or refused for the shared reason', async () => {
  assert.ok(cases.length > 30);
  for (const { name, ticket, expect } of cases) {
    const verdict = await verifyMatchTicket(ticket, expected);
    if (expect.ok) {
      assert.equal(verdict.ok, true, name);
      const { playerId, team, nonce, expiresAtMs } = verdict.claims;
      assert.deepEqual({ player_id: playerId, team, nonce, expires_at_ms: String(expiresAtMs) }, { player_id: expect.player_id, team: expect.team, nonce: expect.nonce, expires_at_ms: expect.expires_at_ms }, name);
    } else {
      assert.deepEqual(verdict, { ok: false, failure: expect.failure }, name);
      assert.ok(TICKET_FAILURES.includes(expect.failure));
    }
  }
});

test('every changed character of a ticket is refused', async () => {
  for (let index = 0; index < valid.length; index++) {
    const changed = valid.slice(0, index) + (valid[index] === 'A' ? 'B' : 'A') + valid.slice(index + 1);
    assert.equal((await verifyMatchTicket(changed, expected)).ok, false, `character ${index}`);
  }
  for (const wrong of [undefined, null, 5, '', '..', valid.slice(0, -1), `${valid}=`, ` ${valid}`]) assert.deepEqual(await verifyMatchTicket(wrong, expected), { ok: false, failure: 'malformed' });
});

test('the secret is hex or base64url of 32 bytes', () => {
  assert.deepEqual(parseMatchSecret(context.match_secret_base64url), secret);
  assert.equal(secret.byteLength, 32);
  for (const wrong of ['', 'ab', context.match_secret_hex.slice(2), `${context.match_secret_base64url}=`, context.match_secret_hex.toUpperCase(), undefined, 5]) assert.equal(parseMatchSecret(wrong), null);
});

test('a verifier admits a ticket once, also when two copies arrive at the same time', async () => {
  const verifier = createTicketVerifier({ serverId: context.server_id, environmentId: context.environment_id, nowMs: () => Number(context.now_ms) });
  assert.deepEqual(await verifier.verify(valid, context.session_id), { ok: false, failure: 'wrong_session' });
  verifier.beginSession(context.session_id.toUpperCase(), secret);
  assert.equal(verifier.hasSession(context.session_id), true);
  const both = await Promise.all([verifier.verify(valid, context.session_id), verifier.verify(valid, context.session_id)]);
  assert.deepEqual(both.map(({ ok, failure }) => ok || failure).toSorted(), ['replayed', true]);
  const late = verifier.verify(cases[1].ticket, context.session_id);
  verifier.endSession(context.session_id);
  assert.deepEqual(await late, { ok: false, failure: 'wrong_session' }, 'the match ended while the ticket was checked');
  assert.equal(verifier.hasSession(context.session_id), false);
});
