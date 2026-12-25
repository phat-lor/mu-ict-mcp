import { SERVICES } from "../auth/services.ts";
import { IdpUnavailableError, InvalidCredentialsError, MuSession, PasswordExpiredError, UnexpectedIdpPageError, type Service } from "../auth/sso.ts";
import { ADVANCED, advancedEnabled, loadConfig, saveConfig, serviceEnabled, updateConfig, withConfigLock, type Config } from "../config.ts";
import { CREDENTIALS_FILE, forgetPassword, savePassword } from "../credentials.ts";
import type { AccountEvent, ActionInfo, AdvancedInfo, SignInFailure } from "./api.ts";

// The setup steps, shared by the web page and the terminal wizard.

/** Write actions shown in setup. None is automated in this release. */
export const ACTIONS: ActionInfo[] = [
  {
    id: "submit-assignment",
    label: "Submit finished assignment",
    service: "mycourses",
    description: "Uploads a file you choose to a MyCourses assignment and submits it.",
    risk: "medium",
    availability: "coming-soon",
  },
  {
    id: "leave-request",
    label: "Draft a leave request",
    service: "portal",
    description:
      "Fills in the in-class absence (sick leave) form from the student portal and drafts the email to your lecturer. You sign and send it yourself.",
    risk: "medium",
    availability: "coming-soon",
  },
  {
    id: "message-lecturer",
    label: "Message a lecturer",
    service: "mycourses",
    description:
      "Drafts an email to a lecturer for you to send yourself. It cannot send for you: MyCourses messaging is turned off, and Outlook mail stays blocked until Mahidol IT approves this app.",
    risk: "medium",
    availability: "coming-soon",
  },
  {
    id: "course-evaluation",
    label: "Course evaluations",
    service: "course-evaluation",
    description: "Helps you fill in the evaluations you still have to do; you submit them yourself.",
    risk: "low",
    availability: "coming-soon",
  },
  {
    id: "registration",
    label: "Registration, add/drop, withdraw",
    service: "e-registration",
    description: "Never automated. Registration changes stay with you.",
    risk: "high",
    availability: "locked",
  },
];

/** Overridable for tests: the services to sign in to, the AD FS origin and the password store. */
export type AccountDeps = {
  services: Service[];
  idpOrigin?: string;
  savePassword: typeof savePassword;
  forgetPassword: typeof forgetPassword;
};
const DEFAULT_DEPS: AccountDeps = { services: SERVICES, savePassword, forgetPassword };

const NETWORK_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

export function classifyFailure(e: unknown): SignInFailure {
  if (e instanceof InvalidCredentialsError) return "wrong-password";
  if (e instanceof PasswordExpiredError) return "password-expired";
  // AD FS failing (5xx, its error page) is an outage to retry later, not something the student must verify.
  if (e instanceof IdpUnavailableError) return "service-down";
  if (e instanceof UnexpectedIdpPageError) return "verification-required";
  // Only a failure to reach the host is "offline"; any other fetch failure (TLS, certificates) is the service's.
  const code = (e as { code?: unknown })?.code ?? ((e as { cause?: { code?: unknown } })?.cause?.code);
  return NETWORK_CODES.has(String(code)) ? "offline" : "service-down";
}

/**
 * Sign in to every enabled service with these credentials, reporting each step through onEvent,
 * and save them only if AD FS accepted the password (at least one service signed in) and the
 * test was not abandoned (signal aborted: the page closed or setup moved on) before saving.
 */
export async function testAndSaveAccount(
  username: string,
  password: string,
  onEvent: (event: AccountEvent) => void,
  signal?: AbortSignal,
  deps: AccountDeps = DEFAULT_DEPS,
): Promise<void> {
  const config = await loadConfig();
  const names = deps.services.filter((s) => serviceEnabled(config, s.name)).map((s) => s.name);
  const session = new MuSession({ services: deps.services, idpOrigin: deps.idpOrigin, getCredentials: async () => ({ username, password }) });
  let signedIn = 0;
  await Promise.all(
    names.map(async (service) => {
      onEvent({ type: "service", service, status: "signing-in" });
      try {
        // navigate, not signIn: signIn accepts whatever page the service ends on, including its error pages.
        const page = await session.navigate(service, session.service(service).signInUrl);
        if (page.status >= 400) throw new Error(`The service answered HTTP ${page.status}.`);
        if (session.service(service).isSignedOutPage?.(page)) {
          throw new Error("The service returned its sign-in page. The account could not be verified.");
        }
        signedIn++;
        onEvent({ type: "service", service, status: "signed-in" });
      } catch (e) {
        onEvent({ type: "service", service, status: "failed", failure: classifyFailure(e), message: e instanceof Error ? e.message : String(e) });
      }
    }),
  );
  // The sign-ins can take minutes: re-read the config under the lock so changes made meanwhile are kept.
  const saved = await withConfigLock(async () => {
    if (!signedIn || signal?.aborted) return undefined;
    const current = await loadConfig();
    const result = await deps.savePassword(username, password);
    await saveConfig({ ...current, username, credentialStore: result.store });
    // Only now that the new account is saved: a failed save above leaves the old account usable.
    if (current.username && current.username !== username) await deps.forgetPassword(current.username);
    return result;
  });
  onEvent(saved ? { type: "done", saved: true, ...saved, credentialsFile: saved.store === "file" ? CREDENTIALS_FILE : undefined } : { type: "done", saved: false });
}

/** Turn services on or off; names that aren't MU ICT services are ignored. */
export async function setServices(services: Record<string, boolean>): Promise<void> {
  const known = Object.fromEntries(Object.entries(services).filter(([n]) => SERVICES.some((s) => s.name === n)));
  await updateConfig((config) => ({ ...config, services: { ...config.services, ...known } }));
}

/** The advanced switches as setup shows them. */
export function advancedInfo(config: Config): AdvancedInfo[] {
  return ADVANCED.map(({ id, label, description, service }) => ({ id, label, description, service, enabled: advancedEnabled(config, id) }));
}

/** Turn advanced switches on or off; ids that aren't ADVANCED switches are ignored. */
export async function setAdvanced(advanced: Record<string, boolean>): Promise<void> {
  const known = Object.fromEntries(Object.entries(advanced).filter(([id]) => ADVANCED.some((a) => a.id === id)));
  await updateConfig((config) => ({ ...config, advanced: { ...config.advanced, ...known } }));
}
