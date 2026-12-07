import { z } from "zod";
import { type Config, type Family, type Route, UserError } from "../config.ts";

type Query = Record<string, string | number | undefined>;

export class ApiError extends UserError {
  readonly family: Family;
  readonly status: number;
  readonly incompatible: boolean;

  constructor(family: Family, status: number, message: string, incompatible = false) {
    super(`${family}: ${message}`);
    this.family = family;
    this.status = status;
    this.incompatible = incompatible;
  }
}

export const unavailable = (error: unknown) =>
  error instanceof ApiError && ([401, 403, 404, 405, 501].includes(error.status) || error.incompatible);

export async function mapBounded<T, U>(items: readonly T[], work: (item: T) => Promise<U>, width = 4): Promise<U[]> {
  const results: U[] = [];
  let next = 0;
  let failed = false;
  let failure: unknown;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (!failed && next < items.length) {
        const index = next++;
        try {
          results[index] = await work(items[index]);
        } catch (error) {
          failed = true;
          failure = error;
        }
      }
    }),
  );
  if (failed) throw failure;
  return results;
}

export class Azure {
  readonly config: Config;
  readonly #token: string;
  readonly #authorization: string;
  readonly #versions = new Map<string, string>();
  readonly #fetch: typeof fetch;
  readonly #signal: AbortSignal;

  constructor(config: Config, pat: string, options: { fetch?: typeof fetch; signal?: AbortSignal } = {}) {
    this.config = config;
    this.#token = pat;
    this.#authorization = `Basic ${Buffer.from(`:${pat}`).toString("base64")}`;
    this.#fetch = options.fetch ?? fetch;
    this.#signal = options.signal ?? AbortSignal.timeout(90_000);
  }

  async get<T>(
    family: Family,
    path: string,
    schema: z.ZodType<T>,
    options: { route?: Route; project?: boolean; query?: Query; preview?: number; preferred?: string } = {},
  ) {
    const root = options.project ? this.config.projectRoot : this.config.hosts.core;
    const base = options.route ? root.replace(this.config.hosts.core, this.config.hosts[options.route]) : root;
    const url = new URL(`${base}/_apis/${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const versionKey = `${family}:${options.preview ?? ""}`;
    const suffix = options.preview ? `-preview.${options.preview}` : "";
    const versions = Array.from(
      new Set(
        [
          this.#versions.get(versionKey),
          this.config.overrides[family],
          ...(options.preferred ? [options.preferred + suffix] : []),
          ...(this.config.platform === "server" ? ["7.0", "7.1"] : ["7.1", "7.0"]).map((version) => version + suffix),
        ].filter((v): v is string => Boolean(v)),
      ),
    );
    let last: ApiError | undefined;
    for (const version of versions) {
      url.searchParams.set("api-version", version);
      const signal = AbortSignal.any([this.#signal, AbortSignal.timeout(12_000)]);
      try {
        const response = await this.#fetch(url, {
          method: "GET",
          headers: { Accept: "application/json", Authorization: this.#authorization },
          redirect: "manual",
          cache: "no-store",
          signal,
        });
        if (!response.ok) {
          const status = response.status;
          const message = [400, 404].includes(status) ? await response.text() : "";
          if (!message) await response.body?.cancel();
          const incompatible =
            /VssVersionNotSupportedException|VssResourceVersionNotSupportedException|VssInvalidApiVersionException|(?:api|resource) version (?:is not supported|specified is (?:invalid|not supported))/iu.test(
              message,
            );
          last = new ApiError(
            family,
            status,
            status === 429
              ? "Azure DevOps rate-limited the request. Try again later."
              : status >= 300 && status < 400
                ? "Azure DevOps redirected the request. Check the URL and PAT; redirects are blocked."
                : `Azure DevOps returned HTTP ${status}. Check connectivity, project access, and PAT scopes.`,
            incompatible,
          );
          if (incompatible) continue;
          throw last;
        }
        if (!response.headers.get("content-type")?.includes("json")) {
          await response.body?.cancel();
          throw new ApiError(family, 401, "Expected Azure DevOps JSON. Check the PAT and sign-in configuration.");
        }
        const body = await response.text();
        const token = this.#token;
        if (body.includes(token) || body.includes(this.#authorization.slice(6))) {
          throw new ApiError(family, 0, "A response contained authentication material and was discarded.");
        }
        const decoded: unknown = JSON.parse(body);
        const canonical = JSON.stringify(decoded);
        if (canonical.includes(token) || canonical.includes(this.#authorization.slice(6))) {
          throw new ApiError(family, 0, "A response contained authentication material and was discarded.");
        }
        const parsed = schema.safeParse(decoded);
        if (!parsed.success) throw new ApiError(family, 0, "Azure DevOps returned an unexpected response shape.");
        this.#versions.set(versionKey, version);
        return { data: parsed.data, next: response.headers.get("x-ms-continuationtoken") ?? undefined };
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(family, 0, signal.aborted ? "The request timed out." : "Network or JSON decoding failed.");
      }
    }
    throw last ?? new ApiError(family, 0, "No compatible API version.");
  }

  async list<T>(
    family: Family,
    path: string,
    item: z.ZodType<T>,
    options: {
      route?: Route;
      project?: boolean;
      query?: Query;
      preview?: number;
      preferred?: string;
      paging?: "offset" | "token";
      topKey?: "$top" | "top";
      pageSize?: number;
      maxPages?: number;
      recentPages?: number;
    } = {},
  ): Promise<T[]> {
    const schema = z.union([z.object({ value: z.array(item) }).transform(({ value }) => value), z.array(item)]);
    const items: T[] = [];
    const tokens = new Set<string>();
    const size = options.pageSize ?? 100;
    let next: string | undefined;
    const pages = options.maxPages ?? 250;
    for (let page = 0; page < pages; page++) {
      const { data, next: token } = await this.get(family, path, schema, {
        ...options,
        query: {
          ...options.query,
          ...(options.paging && { [options.topKey ?? "$top"]: size }),
          ...(options.paging === "offset" && { $skip: items.length }),
          ...(options.paging === "token" && { continuationToken: next }),
        },
      });
      items.push(...data);
      if (options.recentPages === page + 1) return items;
      if (options.paging === "offset" && data.length && page + 1 < pages) continue;
      if (options.paging === "offset" && data.length) break;
      if (options.paging === "token" && token) {
        if (tokens.has(token)) throw new ApiError(family, 0, "Azure DevOps returned a repeated continuation token.");
        tokens.add(token);
        next = token;
        continue;
      }
      return items;
    }
    throw new ApiError(family, 0, "The response exceeded the pagination safety limit.");
  }
}
