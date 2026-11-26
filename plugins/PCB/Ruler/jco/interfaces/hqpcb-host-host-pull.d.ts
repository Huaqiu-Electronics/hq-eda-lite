/** @module Interface hqpcb:host/host-pull@0.1.0 **/
export function takeEvent(): [string, string, string] | undefined;
export function ackEvent(id: string, ok: boolean, resultText: string, errorText: string): void;
