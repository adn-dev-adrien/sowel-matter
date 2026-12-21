export type Command = "on" | "off" | "open" | "close" | "stop" | "position";

export interface OrderResult {
  success: boolean;
  error?: string;
}

/** What the Matter behaviors need from the MQTT side. `send` never throws. */
export interface Orders {
  send(id: string, command: Command, position?: number): Promise<OrderResult>;
  /** Last known on/off state; null when unknown. */
  readOn(id: string): boolean | null;
}
