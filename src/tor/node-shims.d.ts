// Types of the two Node.js modules that the snowflake package of tor-ts uses. build.mjs plugs the replacements in.
declare module "node:events" {
  export class EventEmitter {
    on(event: string, listener: (...args: any[]) => void): this;
    emit(event: string, ...args: unknown[]): boolean;
    listenerCount(event: string): number;
  }
}
declare module "node:crypto" {
  const crypto: { randomBytes(n: number): Uint8Array };
  export default crypto;
}
