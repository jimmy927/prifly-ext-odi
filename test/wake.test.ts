import { afterEach, describe, expect, test } from "bun:test";
import * as git from "../git";
import { wake } from "../index";
import type { ExtensionApi } from "../prifly-api";
import { parseState } from "../state";

const SHA = "b".repeat(40);

afterEach(() => git.setRunner(null));

describe("wake", () => {
  test("sends the notice with a deploy event for the commit", async () => {
    git.setRunner(async () => ({ code: 0, out: "", err: "" }));
    const calls: unknown[][] = [];
    const api = {
      sessions: () => [],
      log: () => {},
      snooze: () => {},
      prompt: async (...args: unknown[]) => {
        calls.push(args);
        return { delivered: true };
      },
    } as unknown as ExtensionApi;
    const state = parseState({
      snoozes: [{ sessionId: "s1", sha: SHA, message: "check {sha}", delayMs: 0 }],
    });
    expect(state.snoozes).toHaveLength(1);
    await wake({ api, state }, "a".repeat(40), "/odi/.git", null);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe("s1");
    expect(calls[0]?.[2]).toEqual({ kind: "deploy", sha: SHA });
    expect(state.snoozes).toHaveLength(0);
  });
});
