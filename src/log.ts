export interface Logger {
  debug(msg: string, ctx?: object): void;
  info(msg: string, ctx?: object): void;
  warn(msg: string, ctx?: object): void;
  error(msg: string, ctx?: object): void;
}

/** JSON lines on stdout. Callers pass messages only, never credentials or pairing codes. */
export function createLogger(write: (line: string) => void = (l) => console.log(l)): Logger {
  const at = (level: string) => (msg: string, ctx?: object) =>
    write(JSON.stringify({ time: new Date().toISOString(), level, msg, ...ctx }));
  return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}

export const silentLogger: Logger = createLogger(() => {});

export const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
