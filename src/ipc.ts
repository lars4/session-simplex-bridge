// Messages between the launcher (main.ts) and the bridge (bridge-main.ts).
export type ToBridge =
  | {
      init: {
        mnemonic: string;
        dbKey: string;
        /** Tor's SOCKS address, or undefined when Tor is turned off. */
        socks?: { host: string; port: number };
        proxyPort: number;
        /** The bridge must find itself locked in, or it doesn't start. */
        sandboxed: boolean;
        /** A port the sandbox must block. */
        baitPort: number;
        torReady: boolean;
        torStatus: string;
      };
    }
  | { tor: { ready: boolean; status: string } }
  | { stop: true };
export type FromBridge = { restartTor: true } | { locked: true };
