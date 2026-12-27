import type { LiveVoiceAccountVoice } from "@t3tools/contracts/liveVoice";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

import { liveVoiceCallAccounts, liveVoicesDiffer } from "./accounts.ts";

const id = ProviderInstanceId.make;
const account = (instanceId: string, voice: string | null): LiveVoiceAccountVoice => ({
  providerInstanceId: id(instanceId),
  voice: voice === null ? null : { id: voice, name: voice },
});
const accounts = [account("home", "maple"), account("work", "breeze"), account("alone", "sol")];
const pools = [
  { instanceId: id("claude_auto"), memberIds: [id("claude")] },
  { instanceId: id("codex_auto"), memberIds: [id("home"), id("work")] },
];

it.each([
  ["a pool T3 prefers by itself, then the rest", pools, null, ["home", "work", "alone"], true],
  ["the pool the setting names, first", pools, "codex_auto", ["home", "work", "alone"], true],
  ["the account the setting names, first", pools, "alone", ["alone", "home", "work"], true],
  ["any account without a pool", [], null, ["home", "work", "alone"], true],
] as const)("compares the voices of %s", (_, configured, chosen, expected, differ) => {
  const found = liveVoiceCallAccounts(accounts, configured, chosen === null ? null : id(chosen));
  expect(found.map(({ providerInstanceId }) => providerInstanceId)).toEqual(expected);
  expect(liveVoicesDiffer(found)).toBe(differ);
});

const signedOut = (instanceId: string): LiveVoiceAccountVoice => ({
  ...account(instanceId, null),
  problem: "signed-out",
});
const unreachable = (instanceId: string, voice: string): LiveVoiceAccountVoice => ({
  ...account(instanceId, voice),
  problem: "unreachable",
});

// The same order LiveVoiceService.resolveSeats tries them in.
it.each([
  [
    "an account outside the pool that would sound different, though the pool can take calls",
    [account("alone", "sol"), account("work", "maple"), account("home", "maple")],
    pools,
    null,
    ["home", "work", "alone"],
    true,
  ],
  [
    "the pool when the account in settings is signed out",
    [account("home", "maple"), account("work", "maple"), signedOut("alone")],
    pools,
    "alone",
    ["alone", "home", "work"],
    false,
  ],
  [
    "every pool, since the thread decides which one goes first",
    [account("home", "maple"), account("work", "maple"), account("spare", "sol")],
    [...pools, { instanceId: id("codex_night"), memberIds: [id("spare")] }],
    null,
    ["home", "work", "spare"],
    true,
  ],
  [
    "an account outside the pool once the whole pool is signed out",
    [signedOut("home"), signedOut("work"), account("alone", "sol")],
    pools,
    null,
    ["home", "work", "alone"],
    false,
  ],
  [
    "what comes after an account that may not open",
    [unreachable("alone", "sol"), account("home", "maple")],
    pools,
    "alone",
    ["alone", "home"],
    true,
  ],
] as const)("falls back to %s", (_, found, configured, chosen, expected, differ) => {
  const result = liveVoiceCallAccounts(found, configured, chosen === null ? null : id(chosen));
  expect(result.map(({ providerInstanceId }) => providerInstanceId)).toEqual(expected);
  expect(liveVoicesDiffer(result)).toBe(differ);
});

it("does not call accounts different because one could not be read", () => {
  expect(liveVoicesDiffer([account("home", "maple"), account("work", null)])).toBe(false);
});
