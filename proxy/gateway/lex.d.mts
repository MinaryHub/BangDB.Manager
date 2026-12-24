export type LexDialect = 'postgres' | 'mysql' | 'mssql' | 'sqlite' | 'bangdb';
export function quotedEnd(sql: string, i: number, d: LexDialect): number;
export function commentEnd(sql: string, i: number, d: LexDialect): number;
export function splitStatements(sql: string, d: LexDialect, cuts?: [number, number][]): string[];
export function splitBatches(sql: string): string[];
export function splitScript(sql: string, d: LexDialect): string[];
