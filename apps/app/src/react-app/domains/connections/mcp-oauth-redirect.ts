import { useEffect, useState } from "react";

/**
 * The callback a connector's own OAuth client must allow. The server owns it:
 * each person has their own loopback port, so on a shared computer the
 * address differs per person. Null until loaded or when it cannot be read.
 */
export function useMcpOAuthRedirectUri(load: (() => Promise<string>) | undefined, enabled: boolean): string | null {
  const [redirectUri, setRedirectUri] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled || !load) return;
    let stopped = false;
    load().then(value => { if (!stopped) setRedirectUri(value); }, () => { if (!stopped) setRedirectUri(null); });
    return () => { stopped = true; };
  }, [load, enabled]);
  return redirectUri;
}
