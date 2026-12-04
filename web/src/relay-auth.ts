import { CTS_RELAY_URL } from "./config";
import { optionalIntegrity, prepareOptionalIntegrity } from "./integrity";
import { relayRequestInit } from "./relay-headers";

/** Le relais est encore public : ne jamais retarder ou refuser une requête si la session manque. */
export function relayFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const session = optionalIntegrity?.peekSession();
  if (!session) prepareOptionalIntegrity();
  return fetch(input, relayRequestInit(input, init, CTS_RELAY_URL, session?.token ?? null));
}
