/**
 * Magpie plugin entry (`magpie.hooks`). The host imports this file once and
 * the listener starts with Magpie. It does not take part in gateway
 * requests, and it declares no options. The sign-in export is unused; Magpie
 * only loads a hooks file that has one.
 */
import { start } from "./serve.ts";

start();

export async function onSignIn(): Promise<undefined> {
  return undefined;
}
