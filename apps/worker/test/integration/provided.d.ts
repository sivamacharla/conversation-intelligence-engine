// The database URL comes from the API's global setup (../api/test/integration/global-setup.ts).
declare module 'vitest' {
  export interface ProvidedContext {
    testDatabaseUrl: string;
  }
}
export {};
