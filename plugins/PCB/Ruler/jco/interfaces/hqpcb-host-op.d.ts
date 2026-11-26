/** @module Interface hqpcb:host/op@0.1.0 **/
export function log(message: string): void;
export function cmdlet(line: string): string;
export function query(sql: string): string;
export function doAction(method: string, body: string): string;
export function call(name: string, argsJson: string): string;
