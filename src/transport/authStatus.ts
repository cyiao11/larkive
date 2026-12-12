// `lark-cli auth status --json` (1.0.100), parsed. It reads only local state:
// the configured app and the logged-in user's token, including the scopes the
// user granted. Unconfigured, it exits 3 with a `config` error envelope.
import { type Brand, parseBrand } from "../brand.ts";
import { isObject, parseJson } from "../json.ts";

export interface UserAuth {
  // "ready" once logged in; "missing" when nobody is.
  readonly status: string;
  readonly available: boolean;
  readonly openId: string | undefined;
  readonly tokenStatus: string | undefined;
  readonly scopes: ReadonlySet<string>;
  readonly expiresAt: string | undefined;
  readonly refreshExpiresAt: string | undefined;
}

export type AuthStatus =
  | { readonly configured: false; readonly message: string }
  | { readonly configured: true; readonly appId: string | undefined; readonly brand: Brand; readonly user: UserAuth };

const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

function firstJson(text: string): unknown {
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  try {
    return parseJson(text.slice(start));
  } catch {
    return undefined;
  }
}

// undefined when the output is neither a status nor a config error.
export function parseAuthStatus(output: { readonly stdout: string; readonly stderr: string }): AuthStatus | undefined {
  const value = firstJson(output.stdout) ?? firstJson(output.stderr);
  if (!isObject(value)) return undefined;
  if (value.ok === false && isObject(value.error)) {
    return value.error.type === "config" ? { configured: false, message: str(value.error.message) ?? "not configured" } : undefined;
  }
  if (!isObject(value.identities)) return undefined;
  const user = isObject(value.identities.user) ? value.identities.user : {};
  return {
    configured: true,
    appId: str(value.appId),
    // lark-cli defaults to feishu.
    brand: parseBrand(value.brand) ?? "feishu",
    user: {
      status: str(user.status) ?? "missing",
      available: user.available === true,
      openId: str(user.openId),
      tokenStatus: str(user.tokenStatus),
      scopes: new Set((str(user.scope) ?? "").split(/\s+/).filter(Boolean)),
      expiresAt: str(user.expiresAt),
      refreshExpiresAt: str(user.refreshExpiresAt),
    },
  };
}

// "lark-cli version 1.0.100" -> "1.0.100"
export const parseVersion = (stdout: string): string | undefined => /\b(\d+\.\d+\.\d+[^\s]*)/.exec(stdout)?.[1];

// `lark-cli auth scopes --json`: the scopes the app has published for user
// tokens (userScopes), or all of them when the app lists no token types.
export function parseAppScopes(stdout: string): ReadonlySet<string> | undefined {
  const value = firstJson(stdout);
  const list = isObject(value) ? (value.userScopes ?? value.scopes) : undefined;
  return Array.isArray(list) ? new Set(list.filter((scope): scope is string => typeof scope === "string")) : undefined;
}

export interface DeviceAuthorization {
  readonly url: string;
  readonly deviceCode: string;
  readonly expiresInSeconds: number;
}

// `lark-cli auth login --no-wait --json`: {verification_url, device_code, expires_in, hint}.
export function parseDeviceAuthorization(stdout: string): DeviceAuthorization | undefined {
  const value = firstJson(stdout);
  if (!isObject(value)) return undefined;
  const url = str(value.verification_url);
  const deviceCode = str(value.device_code);
  const expiresIn = typeof value.expires_in === "number" && value.expires_in > 0 ? value.expires_in : 600;
  return url === undefined || deviceCode === undefined ? undefined : { url, deviceCode, expiresInSeconds: expiresIn };
}

// `lark-cli auth login --device-code <code> --json` stored a token. It also
// exits 3 when the token lacks scopes the app has not published.
export const loginCompleted = (stdout: string): boolean => {
  const value = firstJson(stdout);
  return isObject(value) && value.event === "authorization_complete";
};
