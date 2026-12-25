// The few names these tests use, so `tsc` needs no extra package.
declare module "bun:test" {
  interface Matchers {
    not: Matchers;
    toBe(value: unknown): void;
    toEqual(value: unknown): void;
    toContain(value: unknown): void;
    toMatch(value: RegExp | string): void;
    toBeNull(): void;
    toBeUndefined(): void;
    toMatchObject(wanted: object): void;
    toBeLessThan(value: number): void;
    toBeGreaterThan(value: number): void;
    toBeGreaterThanOrEqual(value: number): void;
    rejects: { toThrow(value?: RegExp | string): Promise<void> };
    toThrow(value?: RegExp | string): void;
  }
  export function expect(value: unknown, message?: string): Matchers;
  type Test = (name: string, run: () => void | Promise<void>, timeoutMs?: number) => void;
  export const test: Test & { skipIf(condition: boolean): Test };
  export function describe(name: string, run: () => void): void;
  export function beforeAll(run: () => void | Promise<void>, timeoutMs?: number): void;
  export function afterAll(run: () => void | Promise<void>, timeoutMs?: number): void;
  export function beforeEach(run: () => void | Promise<void>): void;
  export const mock: { module(path: string, factory: () => unknown): void };
}
