import { z } from "zod";

// The contract between the setup server (setup/server.ts), the setup web app (ui/) and the terminal
// wizard (setup/terminal.tsx). All three import these schemas and types; change them here only.

/** Why a service could not be signed in to, mapped from the sign-in layer's errors. */
export const SignInFailure = z.enum([
  "wrong-password", // AD FS rejected the credentials (sent once, never retried)
  "password-expired", // AD FS asked for a password change
  "verification-required", // MFA or a notice page AD FS wants a person to see
  "service-down", // the service answered with an error or an unusable page
  "offline", // no network / DNS / connection refused
]);
export type SignInFailure = z.infer<typeof SignInFailure>;

export const ServiceInfo = z.object({
  name: z.string(),
  label: z.string(),
  summary: z.string(),
  enabled: z.boolean(),
});
export type ServiceInfo = z.infer<typeof ServiceInfo>;

export const ActionInfo = z.object({
  id: z.string(),
  label: z.string(),
  service: z.string(),
  description: z.string(),
  risk: z.enum(["low", "medium", "high"]),
  /** "coming-soon": shown disabled in this release; "locked": never automated. */
  availability: z.enum(["coming-soon", "locked"]),
});
export type ActionInfo = z.infer<typeof ActionInfo>;

/** An advanced switch: gates a whole group of operations (config.ts ADVANCED). */
export const AdvancedInfo = z.object({
  /** "moodle" (any MyCourses function, moodle.*) or "public" (public faculty sites, public.*). */
  id: z.string(),
  label: z.string(),
  description: z.string(),
  /** The service this switch needs, or null; while that service is off the switch has no effect. */
  service: z.string().nullable(),
  enabled: z.boolean(),
});
export type AdvancedInfo = z.infer<typeof AdvancedInfo>;

/** GET /api/state */
export const SetupState = z.object({
  version: z.string(),
  configDir: z.string(),
  account: z.object({
    username: z.string(),
    store: z.enum(["keyring", "file"]).nullable(),
    credentialsFile: z.string().optional(),
  }),
  services: z.array(ServiceInfo),
  actions: z.array(ActionInfo),
  advanced: z.array(AdvancedInfo),
});
export type SetupState = z.infer<typeof SetupState>;

/** POST /api/account body. */
export const AccountRequest = z.object({ username: z.string().trim().min(1), password: z.string().min(1) });
export type AccountRequest = z.infer<typeof AccountRequest>;

/**
 * POST /api/account streams newline-delimited JSON (content-type application/x-ndjson):
 * one "service" event per state change, then exactly one "done" event.
 */
export const AccountEvent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("service"),
    service: z.string(),
    status: z.enum(["signing-in", "signed-in", "failed"]),
    failure: SignInFailure.optional(),
    message: z.string().optional(),
  }),
  z.object({
    type: z.literal("done"),
    /** False when AD FS rejected the password: nothing was saved. */
    saved: z.boolean(),
    store: z.enum(["keyring", "file"]).optional(),
    /** Why the OS credential store was not used, when store is "file". */
    keyringError: z.string().optional(),
    credentialsFile: z.string().optional(),
  }),
]);
export type AccountEvent = z.infer<typeof AccountEvent>;

/** POST /api/services body: services to turn on or off. Unknown names are ignored. */
export const ServicesRequest = z.object({ services: z.record(z.string(), z.boolean()) });

/** POST /api/advanced body: advanced switches (AdvancedInfo ids) to turn on or off. Unknown ids are ignored. */
export const AdvancedRequest = z.object({ advanced: z.record(z.string(), z.boolean()) });

export const AgentInfo = z.object({
  /** add-mcp agent id, e.g. "claude-code". */
  id: z.string(),
  name: z.string(),
  /** add-mcp found it installed on this computer. */
  detected: z.boolean(),
  /** mu-ict is already in its MCP config. */
  connected: z.boolean(),
});
export type AgentInfo = z.infer<typeof AgentInfo>;

/** A client add-mcp cannot configure correctly; the user pastes this themselves. */
export const ManualSetup = z.object({ client: z.string(), path: z.string(), snippet: z.string() });
export type ManualSetup = z.infer<typeof ManualSetup>;

/** GET /api/agents */
export const AgentsResponse = z.object({ agents: z.array(AgentInfo), manual: z.array(ManualSetup) });
export type AgentsResponse = z.infer<typeof AgentsResponse>;

/** POST /api/connect body. */
export const ConnectRequest = z.object({ agents: z.array(z.string().min(1)).min(1), skill: z.boolean() });
export type ConnectRequest = z.infer<typeof ConnectRequest>;

export const ConnectResult = z.object({
  agent: z.string(),
  name: z.string(),
  ok: z.boolean(),
  /** Config file written, when ok. */
  path: z.string().optional(),
  error: z.string().optional(),
  /** One-line restart hint for this tool, e.g. "Hermes: /reload mcp". */
  restartHint: z.string().optional(),
});
export type ConnectResult = z.infer<typeof ConnectResult>;

/** POST /api/connect response. */
export const ConnectResponse = z.object({
  results: z.array(ConnectResult),
  /** Present when the skill was requested. */
  skill: z.object({ ok: z.boolean(), error: z.string().optional() }).optional(),
});
export type ConnectResponse = z.infer<typeof ConnectResponse>;

/** Every /api/* error: 400 invalid request, 403 expired link (bad token or host), 500 unexpected. */
export const ApiError = z.object({ error: z.string() });
