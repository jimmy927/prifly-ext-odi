/** What prod runs: the `x-app-version` header of the healthcheck (`/` does not carry it). */

export async function prodSha(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  const sha = response.headers.get("x-app-version");
  if (sha === null || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error(`${url} answered ${response.status} without a commit in x-app-version`);
  }
  return sha;
}
