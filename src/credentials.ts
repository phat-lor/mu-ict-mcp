import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { Entry } from "@napi-rs/keyring";
import { CONFIG_DIR, writePrivateFile, type Config } from "./config.ts";
import type { Credentials } from "./auth/sso.ts";

const KEYRING_SERVICE = "mu-ict-mcp";
/** Plain-text fallback for machines without an OS credential store (e.g. headless Linux). */
export const CREDENTIALS_FILE = join(CONFIG_DIR, "credentials.json");

export type SavedPassword = { store: "keyring" | "file"; keyringError?: string };

/** The OS credential store entry for a username. Injected in tests so they never touch the real store. */
export type Keyring = (username: string) => Pick<Entry, "setPassword" | "getPassword" | "deletePassword">;
const osKeyring: Keyring = (username) => new Entry(KEYRING_SERVICE, username);

/**
 * Save the password in the OS credential store (Keychain, Windows Credential Manager,
 * Secret Service); fall back to a user-only JSON file when the store is unavailable.
 */
export async function savePassword(username: string, password: string, keyring = osKeyring): Promise<SavedPassword> {
  try {
    const entry = keyring(username);
    entry.setPassword(password);
    if (entry.getPassword() !== password) throw new Error("the stored password did not read back");
  } catch (e) {
    const keyringError = e instanceof Error ? e.message : String(e);
    await writePrivateFile(CREDENTIALS_FILE, JSON.stringify({ username, password }) + "\n");
    return { store: "file", keyringError };
  }
  // Cleanup is independent of keyring availability. Never fall back on a cleanup error.
  try {
    await rm(CREDENTIALS_FILE, { force: true });
  } catch (cause) {
    throw new Error("Password stored in the keyring but could not remove previous credential file. Check the setup directory.", { cause });
  }
  return { store: "keyring" };
}

/**
 * Remove a username's saved password from both stores (used when the username changes). The
 * fallback file is removed only while it holds this username, never a newer account's password.
 */
export async function forgetPassword(username: string, keyring = osKeyring): Promise<void> {
  try {
    keyring(username).deletePassword();
  } catch {
    // No credential store on this machine: nothing to delete there.
  }
  const saved = await readFile(CREDENTIALS_FILE, "utf8").then((raw) => JSON.parse(raw) as Partial<Credentials>)
    .catch(() => undefined); // missing or unreadable: not this username's
  if (saved?.username === username) await rm(CREDENTIALS_FILE, { force: true });
}

/**
 * Credentials for AD FS, read on demand only (when AD FS asks for a password), never cached.
 * MU_USERNAME + MU_PASSWORD override the saved ones (CI, containers).
 */
export async function loadCredentials(config: Config, keyring = osKeyring): Promise<Credentials> {
  if (process.env.MU_USERNAME && process.env.MU_PASSWORD) {
    return { username: process.env.MU_USERNAME, password: process.env.MU_PASSWORD };
  }
  const { username, credentialStore } = config;
  if (!username || !credentialStore) throw new Error("No MU account saved. Run: npx mu-ict-mcp setup");
  if (credentialStore === "keyring") {
    const password = keyring(username).getPassword();
    if (password == null) throw new Error("The saved MU password is missing from the OS credential store. Run: npx mu-ict-mcp setup");
    return { username, password };
  }
  const saved = JSON.parse(await readFile(CREDENTIALS_FILE, "utf8")) as Partial<Credentials>;
  if (saved.username !== username || !saved.password) throw new Error(`${CREDENTIALS_FILE} does not match the saved account. Run: npx mu-ict-mcp setup`);
  return { username, password: saved.password };
}
