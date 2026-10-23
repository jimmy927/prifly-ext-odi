import { expect, test } from "bun:test";
import { openUrl } from "../open-url";
import type { ExtensionApi } from "../prifly-api";

const URL = "https://example.com/compare?a=1&b=2";

function fake(extra: { [K in keyof ExtensionApi]?: ExtensionApi[K] | undefined }): {
  api: ExtensionApi;
  opened: string[];
} {
  const opened: string[] = [];
  const api = {
    features: ["open-url"],
    openUrl: async (url: string) => {
      opened.push(url);
      return true;
    },
    ...extra,
  } as unknown as ExtensionApi;
  return { api, opened };
}

test("the page is opened through the host's api.openUrl, untouched", async () => {
  const { api, opened } = fake({});
  expect(await openUrl(api, URL)).toBe(true);
  expect(opened).toEqual([URL]);
});

test("a host that could not open it says so", async () => {
  const { api } = fake({ openUrl: async () => false });
  expect(await openUrl(api, URL)).toBe(false);
});

test("a host that throws is not opened, and does not throw", async () => {
  const { api } = fake({
    openUrl: async () => {
      throw new Error("boom");
    },
  });
  expect(await openUrl(api, URL)).toBe(false);
});

test("a host without the open-url feature is not opened, and is not called", async () => {
  const { api, opened } = fake({ features: [] });
  expect(await openUrl(api, URL)).toBe(false);
  expect(opened).toEqual([]);
  const old = fake({ features: undefined });
  expect(await openUrl(old.api, URL)).toBe(false);
  expect(old.opened).toEqual([]);
});

test("a host that lists the feature but has no openUrl is not opened", async () => {
  const { api } = fake({ openUrl: undefined });
  expect(await openUrl(api, URL)).toBe(false);
});
